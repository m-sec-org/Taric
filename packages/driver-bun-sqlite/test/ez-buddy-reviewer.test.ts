import { expect, test } from "bun:test";
import { digest, uuidv7 } from "@taric/core";
import { withEbAuthority, prepareEbReport, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];
const sha = (value: unknown) => digest(value);

async function ready(f: Fixture) {
  const report = await prepareEbReport(f);
  const evidence = await uploadEbArtifact(f, report.sessionId, "可审核证据正文", report.host, { chunkBytes: 4 });
  let previousHash: string | null = null;
  for (let sequence = 1; sequence <= 4; sequence += 1) {
    const appended = await f.dispatch("eb.history.append", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main", sequence, previousHash, event: { 内容: `审核历史${sequence}` } });
    previousHash = appended.hash;
  }
  const content = {
    ...report.content,
    checklistResults: [{ itemId: "criterion:1", conclusion: "已验证", evidenceRefs: [evidence.content_ref] }],
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
  };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await f.dispatch("eb.report.accept", report.host, { ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: sha(content) });
  const query = { engagementId: f.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await f.dispatch("eb.review.freeze", f.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await f.dispatch("eb.review.query", f.host, query)).currentSnapshot!;
  const authorization = await f.dispatch("eb.processing.authorize", f.operator, {
    engagementId: f.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref],
    expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: sha({ policy: "独立审核" }),
  });
  const executionId = `reviewer:${uuidv7()}`;
  const input = {
    version: "eb.reviewer.execution/1", executionId, reviewCaseId: query.reviewCaseId, shardId: `${report.assignmentId}:r1:shard-1`,
    assignmentId: report.assignmentId, reviewerPrincipal: "独立审核员", snapshotRevision: frozen.snapshotRevision, snapshotHash: frozen.snapshotHash,
    reportRevision: accepted.reportRevision, sourceWatermark: content.historyWatermark.throughSequence, attemptId: report.execution.fence.attemptId,
    manifestHash: snapshot.taskManifestHash, policyDigest: sha({ policy: "独立审核" }), itemIds: ["criterion:1"],
    requestDigest: sha({ input: "冻结审核输入" }), leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  const { requestDigest: _digest, ...intentBody } = input;
  input.requestDigest = sha(intentBody);
  const job = await f.dispatch("eb.job.enqueue", f.host, {
    engagementId: f.engagementId, requestId: `job:${executionId}`, kind: "review", input, inputDigest: sha(input),
    processingAuthorizationRef: authorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
  });
  const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
  const result = {
    version: 1, shardId: input.shardId, assignmentId: snapshot.assignmentId, reviewerPrincipal: input.reviewerPrincipal,
    reportRevision: snapshot.reportRevision, sourceWatermark: snapshot.historyWatermark.throughSequence,
    attemptId: snapshot.solverFence.attemptId, snapshotHash: snapshot.snapshotHash, manifestHash: snapshot.taskManifestHash,
    policyDigest: input.policyDigest, items: [{ itemId: "criterion:1", verdict: "verified" as const }],
  };
  return { report, query, frozen, input, execution, snapshot, result };
}

test("Reviewer意图结果未知查询跨进程持久且非法结果拒绝", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    const begin = { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution };
    expect(await f.dispatch("eb.review.execution.begin", f.host, begin)).toMatchObject({ created: true, status: "begun" });
    await expect(f.dispatch("eb.review.execution.begin", f.host, { ...begin, requestId: uuidv7() })).rejects.toMatchObject({ code: "operation_unknown" });
    await expect(f.dispatch("eb.review.execution.result", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, expectedRevision: 0,
      result: { ...r.result, items: [] },
    })).rejects.toMatchObject({ code: "validation_error" });
    await f.dispatch("eb.review.execution.unknown", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, expectedRevision: 0, reason: "provider终态未知" });
    await expect(f.dispatch("eb.review.execution.begin", f.host, { ...begin, requestId: uuidv7() })).rejects.toMatchObject({ code: "operation_unknown" });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.review.execution.query", f.host, { engagementId: f.engagementId, executionId: r.input.executionId })).toMatchObject({ status: "unknown" });
  });
}, 30_000);

test("Reviewer合法结果幂等提交并进入Planner阶段", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
    const request = { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, expectedRevision: 0, result: r.result };
    const committed = await f.dispatch("eb.review.execution.result", f.host, request);
    expect(committed).toMatchObject({ status: "completed", result: r.result });
    expect(await f.dispatch("eb.review.execution.result", f.host, { ...request, requestId: uuidv7() })).toMatchObject({ status: "completed", result: r.result });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.review.execution.query", f.host, { engagementId: f.engagementId, executionId: r.input.executionId })).toMatchObject({ status: "completed", result: r.result });
    expect((await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId })).phase).toBe("awaiting_planner");
  });
}, 30_000);

test("Manager决策映射校验修订运行栅栏和物理停止绑定", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
    await f.dispatch("eb.review.execution.result", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, expectedRevision: 0, result: r.result });
    const assignment = await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId });
    const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "continue" as const, assignmentId: r.snapshot.assignmentId, reviewCaseId: r.query.reviewCaseId, snapshotHash: r.frozen.snapshotHash, reason: "审核通过" };
    const request = {
      engagementId: f.engagementId, requestId: uuidv7(), expectedAssignmentRevision: assignment.revision, decision,
      physicalStop: {
        assignmentId: r.snapshot.assignmentId, decisionId: decision.decisionId, runId: r.snapshot.solverFence.runId,
        attemptId: r.snapshot.solverFence.attemptId, generation: r.snapshot.solverFence.generation, managerEpoch: r.snapshot.solverFence.managerEpoch,
        identity: { state: "unbound" }, outcome: "unknown", treeExited: false, channelsClosed: false, ownedJobsReconciled: false,
        ownedActionIds: [], unresolvedActionIds: [r.snapshot.solverFence.runId], inventoryDigest: null,
      },
    };
    await expect(f.dispatch("eb.assignment.decision.apply", f.host, request)).rejects.toMatchObject({ code: "physical_stop_unknown" });
    const stopped = { ...request, physicalStop: { ...request.physicalStop, outcome: "absent" as const, treeExited: true, channelsClosed: true, ownedJobsReconciled: true, unresolvedActionIds: [], inventoryDigest: sha({ inventory: "完整停止" }) } };
    expect(await f.dispatch("eb.assignment.decision.apply", f.host, stopped)).toMatchObject({ phase: "continuing", assignmentRevision: assignment.revision + 1 });
    await expect(f.dispatch("eb.assignment.decision.apply", f.host, { ...stopped, requestId: uuidv7(), expectedAssignmentRevision: assignment.revision })).rejects.toMatchObject({ code: "stale_version" });
  });
}, 30_000);

test("未触达Provider的Reviewer取消保持cancelled且不伪装完成", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
    await f.dispatch("eb.review.execution.cancel", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, expectedRevision: 0, reason: "宿主在Provider前取消" });
    expect(await f.dispatch("eb.review.execution.query", f.host, { engagementId: f.engagementId, executionId: r.input.executionId })).toMatchObject({ status: "cancelled", result: null });
    expect((await f.driver.get("SELECT status FROM eb_jobs WHERE job_id=?", r.execution.jobId)).status).toBe("cancelled");
    expect((await f.driver.get("SELECT status FROM work_runs WHERE run_id=?", r.execution.fence.runId)).status).toBe("cancelled");
    expect((await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId })).phase).toBe("manual_review");
    await expect(f.dispatch("eb.job.commit", f.host, { engagementId: f.engagementId, requestId: uuidv7(), execution: r.execution, result: { outcome: "cancelled" } })).rejects.toMatchObject({ code: "stale_version" });
  });
}, 30_000);

test("物理停止未知时hold决策只能进入manual_review", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
    await f.dispatch("eb.review.execution.result", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, expectedRevision: 0, result: r.result });
    const assignment = await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId });
    const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "hold" as const, assignmentId: r.snapshot.assignmentId, reviewCaseId: r.query.reviewCaseId, snapshotHash: r.frozen.snapshotHash, reason: "物理停止未知" };
    const result = await f.dispatch("eb.assignment.decision.apply", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), expectedAssignmentRevision: assignment.revision, decision,
      physicalStop: { assignmentId: r.snapshot.assignmentId, decisionId: decision.decisionId, runId: r.snapshot.solverFence.runId, attemptId: r.snapshot.solverFence.attemptId, generation: r.snapshot.solverFence.generation, managerEpoch: r.snapshot.solverFence.managerEpoch, identity: { state: "unbound" }, outcome: "unknown", treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [r.snapshot.solverFence.runId], inventoryDigest: null },
    });
    expect(result).toMatchObject({ phase: "manual_review", assignmentRevision: assignment.revision + 1 });
  });
}, 30_000);
