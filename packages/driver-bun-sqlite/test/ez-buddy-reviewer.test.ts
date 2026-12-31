import { expect, test } from "bun:test";
import { digest, requireCurrentPhysicalStop, uuidv7 } from "@taric/core";
import { ackEbEffect, createEbAssignment, currentEbManager, withEbAuthority, prepareEbReport, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];
const sha = (value: unknown) => digest(value);
const policyDigest = sha({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

async function ready(f: Fixture, options: { criteria?: string[] } = {}) {
  const criteria = options.criteria ?? ["只访问回环目标"];
  const report = await prepareEbReport(f, { assignment: await createEbAssignment(f, { acceptanceCriteria: criteria }) });
  const evidence = await uploadEbArtifact(f, report.sessionId, "可审核证据正文", report.host, { chunkBytes: 4 });
  let previousHash: string | null = null;
  for (let sequence = 1; sequence <= 4; sequence += 1) {
    const appended = await f.dispatch("eb.history.append", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main", sequence, previousHash, event: { 内容: `审核历史${sequence}` } });
    previousHash = appended.hash;
  }
  const content = {
    ...report.content,
    checklistResults: criteria.map((_, index) => ({ itemId: `criterion:${index + 1}`, conclusion: "已验证", evidenceRefs: [evidence.content_ref] })),
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
  };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await f.dispatch("eb.report.accept", report.host, { ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: sha(content) });
  const query = { engagementId: f.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await f.dispatch("eb.review.freeze", f.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await f.dispatch("eb.review.query", f.host, query)).currentSnapshot!;
  const authorization = await f.dispatch("eb.processing.authorize", f.operator, {
    engagementId: f.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref],
    expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: policyDigest,
  });
  const reviewPolicy = { maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, promptTokens: 100, outputTokens: 100 };
  const groups: string[][] = [];
  let currentIds: string[] = [], redactedBytes = 0, inputTokens = reviewPolicy.promptTokens + reviewPolicy.outputTokens;
  for (const item of snapshot.reviewItems) {
    const exceeds = currentIds.length > 0 && (currentIds.length + 1 > reviewPolicy.maxItemsPerShard || redactedBytes + item.redactedBytes > reviewPolicy.maxRedactedBytesPerShard || inputTokens + item.tokenCount > reviewPolicy.maxInputTokensPerShard);
    if (exceeds) {
      groups.push(currentIds);
      currentIds = [];
      redactedBytes = 0;
      inputTokens = reviewPolicy.promptTokens + reviewPolicy.outputTokens;
    }
    currentIds.push(item.itemId);
    redactedBytes += item.redactedBytes;
    inputTokens += item.tokenCount;
  }
  if (currentIds.length) groups.push(currentIds);
  const inputs = groups.map((itemIds, index) => {
    const executionId = `reviewer:${uuidv7()}`;
    return {
      version: "eb.reviewer.execution/1", executionId, reviewCaseId: query.reviewCaseId, shardId: `${report.assignmentId}:r1:shard-${index + 1}`,
      assignmentId: report.assignmentId, reviewerPrincipal: "独立审核员", snapshotRevision: frozen.snapshotRevision, snapshotHash: frozen.snapshotHash,
      reportRevision: accepted.reportRevision, sourceWatermark: content.historyWatermark.throughSequence, attemptId: report.execution.fence.attemptId,
      manifestHash: snapshot.taskManifestHash, policyDigest: policyDigest, itemIds,
      requestDigest: sha({ input: "冻结审核输入" }), leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
  }).map(input => {
    const { requestDigest: _digest, ...intentBody } = input;
    return { ...input, requestDigest: sha(intentBody) };
  });
  const executions = [];
  for (const input of inputs) {
    const job = await f.dispatch("eb.job.enqueue", f.host, {
      engagementId: f.engagementId, requestId: `job:${input.executionId}`, kind: "review", input, inputDigest: sha(input),
      processingAuthorizationRef: authorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
    });
    executions.push(await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId }));
  }
  const results = inputs.map(input => ({
    version: 1, shardId: input.shardId, assignmentId: snapshot.assignmentId, reviewerPrincipal: input.reviewerPrincipal,
    reportRevision: snapshot.reportRevision, sourceWatermark: snapshot.historyWatermark.throughSequence,
    attemptId: snapshot.solverFence.attemptId, snapshotHash: snapshot.snapshotHash, manifestHash: snapshot.taskManifestHash,
    policyDigest: input.policyDigest, items: input.itemIds.map(itemId => ({ itemId, verdict: "verified" as const })),
  }));
  return { report, accepted, query, frozen, input: inputs[0]!, execution: executions[0]!, snapshot, result: results[0]!, inputs, executions, results, evidence };
}

type ReviewVerdictKind = "verified" | "blocked" | "missing" | "unsupported" | "contradictory";
async function stoppedDecision(f: Fixture, verdicts: readonly ReviewVerdictKind[]) {
  const r = await ready(f, { criteria: verdicts.map((_, index) => `审核项${index + 1}`) });
  await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
  const result = { ...r.result, items: r.result.items.map((item, index) => ({ ...item, verdict: verdicts[index]! })) };
  await f.dispatch("eb.review.execution.result", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, expectedRevision: 0, result });
  const assignment = await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId });
  const target = { ...await currentEbManager(f), effectId: r.accepted.stopEffectId, runId: r.snapshot.solverFence.runId, fence: r.snapshot.solverFence, kind: "stop" as const };
  const claim = await f.dispatch("eb.effect.claim", f.host, { ...target, requestId: uuidv7() });
  const ack = await ackEbEffect(f, target, claim, { state: "unbound" }, "absent");
  const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: r.snapshot.assignmentId, reviewCaseId: r.query.reviewCaseId, snapshotHash: r.frozen.snapshotHash, reason: "按真实审核结论停止" };
  return { assignment, snapshot: r.snapshot, request: {
    engagementId: f.engagementId, requestId: uuidv7(), expectedAssignmentRevision: assignment.revision, decision,
    physicalStop: { ...ack.request.proof.observation, assignmentId: r.snapshot.assignmentId, decisionId: decision.decisionId, runId: r.snapshot.solverFence.runId, attemptId: r.snapshot.solverFence.attemptId, generation: r.snapshot.solverFence.generation, managerEpoch: r.snapshot.solverFence.managerEpoch },
  } };
}

test("终态审核决策原子更新本分派原生覆盖并保留证据与幂等版本", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const { request, snapshot } = await stoppedDecision(f, ["verified"]);
    const cellId = snapshot.coverageCellRefs[0]!;
    const cell = await f.store.get(cellId);
    const untouched = await f.dispatch("coverage.record", f.host, { engagement_id: f.engagementId, resource_ref: cell.resource_ref, scope_revision_ref: cell.scope_revision_ref, policy_digest: cell.policy_digest, test_category: "其他分派覆盖", conditions: [], status: "not_tested", limitations: [], expected_version: 0, idempotency_key: uuidv7() });
    expect(cell.status).toBe("not_tested");
    const receipt = await f.dispatch("eb.assignment.decision.apply", f.host, request);
    const updated = await f.store.get(cellId);
    expect(updated).toMatchObject({ status: "tested_no_observation", version: cell.version + 1 });
    const evidence = await Promise.all(updated.evidence_refs.map(ref => f.store.get(ref)));
    expect(evidence.map(item => item.artifact_ref.content_ref)).toEqual([snapshot.reportArtifactRef, ...snapshot.evidence.map(item => item.ref)]);
    expect(evidence.every(item => item.statement.includes(snapshot.snapshotHash) && item.statement.includes(request.decision.decisionId))).toBe(true);
    expect(await f.store.get(untouched.id)).toMatchObject({ status: "not_tested", version: untouched.version });
    expect(await f.dispatch("eb.assignment.decision.apply", f.host, request)).toEqual(receipt);
    expect((await f.store.get(cellId)).version).toBe(updated.version);
  });
}, 30_000);

test("原生覆盖提交失败回滚终态决策及分派阶段", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const { request, snapshot, assignment } = await stoppedDecision(f, ["verified"]);
    const original = f.store.commit;
    f.store.commit = async function(record, ...rest) {
      if (record.kind === "coverage") throw new Error("覆盖提交故障注入");
      return await original.call(this, record, ...rest);
    };
    try {
      await expect(f.dispatch("eb.assignment.decision.apply", f.host, request)).rejects.toMatchObject({ code: "internal_error" });
      expect(await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: snapshot.assignmentId })).toMatchObject({ phase: "awaiting_planner", revision: assignment.revision });
      expect((await f.store.get(snapshot.coverageCellRefs[0]!)).status).toBe("not_tested");
      expect((await f.driver.get("SELECT count(*) AS total FROM eb_assignment_decisions WHERE assignment_id=?", snapshot.assignmentId)).total).toBe(0);
    } finally { f.store.commit = original; }
  });
}, 30_000);

for (const status of ["positive", "tested_no_observation", "blocked", "blocked_by_control", "inconclusive", "not_applicable"] as const) {
  test(`终态审核决策保留覆盖既有结论：${status}`, async () => {
    await withEbAuthority(async (f: Fixture) => {
      const { request, snapshot } = await stoppedDecision(f, ["verified"]);
      const cell = await f.store.get(snapshot.coverageCellRefs[0]!);
      await f.dispatch("coverage.record", f.host, { engagement_id: f.engagementId, resource_ref: cell.resource_ref, scope_revision_ref: cell.scope_revision_ref, policy_digest: cell.policy_digest, test_category: cell.test_category, conditions: cell.conditions, status, limitations: ["保留原始限制"], ...(status === "not_applicable" ? { not_applicable_reason: "已批准不适用" } : {}), cell_id: cell.id, expected_version: cell.version, idempotency_key: uuidv7() });
      const existing = await f.store.get(cell.id);
      await f.dispatch("eb.assignment.decision.apply", f.host, request);
      expect(await f.store.get(cell.id)).toEqual(existing);
    });
  }, 30_000);
}

for (const verdicts of [["missing"], ["unsupported"], ["contradictory"], ["blocked", "missing"], ["blocked", "unsupported"], ["blocked", "contradictory"]] as const) {
  test(`停止决策拒绝未决审核且不改变分派：${verdicts.join("、")}`, async () => {
    await withEbAuthority(async (f: Fixture) => {
      const { assignment, request } = await stoppedDecision(f, verdicts);
      await expect(f.dispatch("eb.assignment.decision.apply", f.host, request)).rejects.toMatchObject({ code: "conflict" });
      expect(await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: request.decision.assignmentId })).toMatchObject({ phase: "awaiting_planner", revision: assignment.revision });
      expect((await f.driver.get("SELECT count(*) AS total FROM eb_assignment_decisions WHERE assignment_id=?", request.decision.assignmentId)).total).toBe(0);
    });
  }, 30_000);
}

for (const [verdicts, phase] of [[["verified"], "verified_complete"], [["verified", "blocked"], "verified_blocked"]] as const) {
  test(`停止决策保持确定审核的合法阶段：${phase}`, async () => {
    await withEbAuthority(async (f: Fixture) => {
      const { assignment, request } = await stoppedDecision(f, verdicts);
      expect(await f.dispatch("eb.assignment.decision.apply", f.host, request)).toMatchObject({ phase, assignmentRevision: assignment.revision + 1 });
      expect(await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: request.decision.assignmentId })).toMatchObject({ phase, revision: assignment.revision + 1 });
      const manifest = JSON.parse((await f.driver.get("SELECT task_manifest FROM eb_assignments WHERE assignment_id=?", request.decision.assignmentId)).task_manifest);
      expect((await f.store.get(manifest.coverageCellRefs[0])).status).toBe(phase === "verified_blocked" ? "blocked" : "tested_no_observation");
    });
  }, 30_000);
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
    expect(await f.driver.get("SELECT status, active_run_ref FROM eb_jobs WHERE job_id=?", r.execution.jobId)).toEqual({ status: "failed", active_run_ref: null });
    await expect(f.dispatch("eb.review.execution.begin", f.host, { ...begin, requestId: uuidv7() })).rejects.toMatchObject({ code: "operation_unknown" });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.review.execution.query", f.host, { engagementId: f.engagementId, executionId: r.input.executionId })).toMatchObject({ status: "unknown" });
  });
}, 30_000);

test("Reviewer意图不能把证据引用当作审核项命名空间", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    const input = { ...r.input, executionId: `reviewer:${uuidv7()}`, itemIds: [r.evidence.content_ref] };
    const { requestDigest: _digest, ...intentBody } = input;
    input.requestDigest = sha(intentBody);
    const authorization = await f.dispatch("eb.processing.authorize", f.operator, {
      engagementId: f.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [r.evidence.content_ref],
      expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: input.policyDigest,
    });
    const job = await f.dispatch("eb.job.enqueue", f.host, { engagementId: f.engagementId, requestId: `job:${input.executionId}`, kind: "review", input, inputDigest: sha(input), processingAuthorizationRef: authorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    await expect(f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: input.executionId, execution })).rejects.toMatchObject({ code: "validation_error" });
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

test("通用Job提交不能绕过Reviewer领域结果合同", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
    await expect(f.dispatch("eb.job.commit", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), execution: r.execution, result: { outcome: "completed", items: [] },
    })).rejects.toMatchObject({ code: "authorization_error" });
    expect((await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId })).phase).toBe("audit_running");
  });
}, 30_000);

test("任一Reviewer分片完成不能提前推进Assignment", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f, { criteria: ["第一项审核".repeat(9000), "第二项审核".repeat(9000)] });
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.inputs[0]!.executionId, execution: r.executions[0]! });
    await f.dispatch("eb.review.execution.result", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.inputs[0]!.executionId, expectedRevision: 0, result: r.results[0]! });
    const partial = await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId });
    expect(partial.phase).toBe("audit_running");
    const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "continue" as const, assignmentId: r.snapshot.assignmentId, reviewCaseId: r.query.reviewCaseId, snapshotHash: r.frozen.snapshotHash, reason: "不能部分审核继续" };
    await expect(f.dispatch("eb.assignment.decision.apply", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), expectedAssignmentRevision: partial.revision, decision,
      physicalStop: { assignmentId: r.snapshot.assignmentId, decisionId: decision.decisionId, runId: r.snapshot.solverFence.runId, attemptId: r.snapshot.solverFence.attemptId, generation: r.snapshot.solverFence.generation, managerEpoch: r.snapshot.solverFence.managerEpoch, identity: { state: "unbound" }, outcome: "unknown", treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [r.snapshot.solverFence.runId], inventoryDigest: null },
    })).rejects.toMatchObject({ code: "conflict" });
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.inputs[1]!.executionId, execution: r.executions[1]! });
    await f.dispatch("eb.review.execution.result", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.inputs[1]!.executionId, expectedRevision: 0, result: r.results[1]! });
    expect((await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId })).phase).toBe("awaiting_planner");
  });
}, 30_000);

test("Reviewer不能用单个分片吞并确定性拆分的全部审核项", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f, { criteria: ["第一项审核".repeat(9000), "第二项审核".repeat(9000)] });
    const input = { ...r.input, executionId: `reviewer:${uuidv7()}`, itemIds: ["criterion:1", "criterion:2"] };
    const { requestDigest: _digest, ...intentBody } = input;
    input.requestDigest = sha(intentBody);
    const authorization = await f.dispatch("eb.processing.authorize", f.operator, {
      engagementId: f.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [r.evidence.content_ref],
      expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: input.policyDigest,
    });
    const job = await f.dispatch("eb.job.enqueue", f.host, { engagementId: f.engagementId, requestId: `job:${input.executionId}`, kind: "review", input, inputDigest: sha(input), processingAuthorizationRef: authorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    await expect(f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: input.executionId, execution })).rejects.toMatchObject({ code: "conflict" });
    expect((await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId })).phase).toBe("awaiting_audit");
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
    await expect(f.dispatch("eb.assignment.decision.apply", f.host, {
      ...request, requestId: uuidv7(),
      physicalStop: { ...request.physicalStop, outcome: "running" as const, treeExited: true, channelsClosed: true, ownedJobsReconciled: true, unresolvedActionIds: [], inventoryDigest: sha({ inventory: "伪造运行中完整停止" }) },
    })).rejects.toMatchObject({ code: "validation_error" });
    await expect(f.dispatch("eb.assignment.decision.apply", f.host, {
      ...request, requestId: uuidv7(),
      physicalStop: { ...request.physicalStop, outcome: "running" as const, treeExited: false, channelsClosed: false, ownedJobsReconciled: false, unresolvedActionIds: [r.snapshot.solverFence.runId], inventoryDigest: null },
    })).rejects.toMatchObject({ code: "physical_stop_unknown" });
    const { currentEbManager, physicalProof, signEbPhysical } = await import("../../core/test/helpers/ez-buddy.mjs");
    const manager = await currentEbManager(f);
    const target = { ...manager, effectId: String(r.accepted.stopEffectId), runId: r.snapshot.solverFence.runId, fence: r.snapshot.solverFence, kind: "stop" as const };
    const claim = await f.dispatch("eb.effect.claim", f.host, { ...target, requestId: uuidv7() });
    const proof = await physicalProof(f, { state: "unbound" }, "absent");
    await f.dispatch("eb.effect.ack", f.host, signEbPhysical("eb.effect.ack", { ...target, requestId: uuidv7(), claimRef: claim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
    const observation = { ...proof.observation };
    const stopped = { ...request, physicalStop: { ...request.physicalStop, ...observation } };
    await expect(f.dispatch("eb.assignment.decision.apply", f.host, {
      ...stopped, requestId: uuidv7(),
      physicalStop: { ...stopped.physicalStop, inventoryDigest: sha({ inventory: "无关完整观察" }) },
    })).rejects.toMatchObject({ code: "invalid_receipt" });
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
    await expect(f.dispatch("eb.job.commit", f.host, { engagementId: f.engagementId, requestId: uuidv7(), execution: r.execution, result: { outcome: "cancelled" } })).rejects.toMatchObject({ code: "authorization_error" });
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


test("分派查询只向可信主机投影当前Solver签名停止观察", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const { request, snapshot } = await stoppedDecision(f, ["verified"]);
    const query = { engagementId: f.engagementId, assignmentId: snapshot.assignmentId };
    const projected = await f.dispatch("eb.assignment.query", f.host, query);
    const { assignmentId: _assignment, decisionId: _decision, runId: _run, attemptId: _attempt, generation: _generation, managerEpoch: _epoch, ...observation } = request.physicalStop;
    expect(projected.physicalStopFence).toEqual(snapshot.solverFence);
    expect(projected.physicalStopObservation).toEqual(observation);
    await f.driver.run("UPDATE eb_runtime_effects SET fence_body=json_set(fence_body,'$.generation',999) WHERE engagement_id=? AND assignment_id=? AND kind='stop'", f.engagementId, snapshot.assignmentId);
    expect(await f.dispatch("eb.assignment.query", f.host, query)).toMatchObject({ physicalStopFence: null, physicalStopObservation: null });
    await f.driver.run("UPDATE eb_runtime_effects SET fence_body=? WHERE engagement_id=? AND assignment_id=? AND kind='stop'", JSON.stringify(snapshot.solverFence), f.engagementId, snapshot.assignmentId);

    await expect(f.dispatch("eb.assignment.query", f.operator, query)).rejects.toMatchObject({ code: "authorization_error" });
    await f.driver.run("UPDATE eb_runtime_effects SET status='unknown' WHERE engagement_id=? AND assignment_id=? AND kind='stop'", f.engagementId, snapshot.assignmentId);
    expect(await f.dispatch("eb.assignment.query", f.host, query)).toMatchObject({ physicalStopFence: null, physicalStopObservation: null });
    await f.driver.run("UPDATE eb_runtime_effects SET status='applied' WHERE engagement_id=? AND assignment_id=? AND kind='stop'", f.engagementId, snapshot.assignmentId);
    await f.driver.run("UPDATE eb_engagement_control SET supervisor_incarnation='新监管代次' WHERE engagement_id=?", f.engagementId);
    expect(await f.dispatch("eb.assignment.query", f.host, query)).toMatchObject({ physicalStopFence: null, physicalStopObservation: null });
  });
}, 30_000);

test("requireCurrentPhysicalStop 接受合法 inherit_readonly 证明并拒绝缺失或未关闭的 ipcClosed/processGroupExited", async () => {
  const engagementId = uuidv7(), assignmentId = uuidv7(), decisionId = uuidv7(), workItemId = uuidv7(), runId = uuidv7(), attemptId = uuidv7(), effectId = uuidv7();
  const supervisorIncarnation = "sup-inherit-1";
  const fence = { workItemId, runId, attemptId, generation: 1, owner: "host-1", managerEpoch: 1 };
  const identity = { state: "bound" as const, hostId: "host-1", bootId: "boot-1", supervisorIncarnation, workerId: "w-1", containerId: "inherit_readonly:9001", processStartIdentity: "inherit_readonly:9001:2026-12-27T00:00:00.000Z" };
  const observation = { isolationProfile: "inherit_readonly" as const, pid: 9001, processGroupExited: true, ipcClosed: true, identity, outcome: "exited" as const, treeExited: true, channelsClosed: true, ownedJobsReconciled: true, ownedActionIds: [] as string[], unresolvedActionIds: [] as string[], inventoryDigest: null };
  const validStop = { assignmentId, decisionId, runId, attemptId, generation: 1, managerEpoch: 1, ...observation };
  const tx = {
    sql: {
      all: async (sql: string) => {
        if (sql.includes("FROM eb_runtime_effects")) return [{ effect_id: effectId, assignment_id: assignmentId, run_id: runId, attempt_id: attemptId, fence_body: JSON.stringify(fence), kind: "stop", status: "applied", identity_body: JSON.stringify(identity), identity_hash: digest(identity), claim_ref: "claim-1", receipt_ref: "eb.execution.reconcile:rcpt-1" }];
        if (sql.includes("FROM eb_physical_receipts")) return [{ operation: "eb.execution.reconcile", body: JSON.stringify({ request: { observation: { observerSupervisorIncarnation: supervisorIncarnation, observation } } }) }];
        return [];
      },
      get: async (sql: string) => sql.includes("FROM eb_engagement_control") ? { supervisor_incarnation: supervisorIncarnation } : undefined,
    },
  } as never;
  const principal = { role: "host" as const, id: "host-1", engagementId };
  await expect(requireCurrentPhysicalStop(tx, principal, assignmentId, fence, validStop)).resolves.toBeUndefined();
  const { ipcClosed: _ipc, ...missingIpc } = validStop;
  await expect(requireCurrentPhysicalStop(tx, principal, assignmentId, fence, missingIpc as never)).rejects.toMatchObject({ code: "invalid_receipt" });
  await expect(requireCurrentPhysicalStop(tx, principal, assignmentId, fence, { ...validStop, ipcClosed: false })).rejects.toMatchObject({ code: "invalid_receipt" });
  await expect(requireCurrentPhysicalStop(tx, principal, assignmentId, fence, { ...validStop, processGroupExited: false })).rejects.toMatchObject({ code: "invalid_receipt" });
  await expect(requireCurrentPhysicalStop(tx, principal, assignmentId, fence, { ...validStop, treeExited: false })).rejects.toMatchObject({ code: "invalid_receipt" });
});

test("reconcile 对未开始执行的 review 任务安全重入队并允许重新 claim", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    const { claimEbStop, physicalProof, signEbPhysical } = await import("../../core/test/helpers/ez-buddy.mjs");
    const stop = await claimEbStop(f, { execution: r.execution });
    const reconcile = signEbPhysical("eb.execution.reconcile", {
      ...await currentEbManager(f),
      requestId: uuidv7(),
      fence: r.execution.fence,
      effectId: stop.target.effectId,
      claimRef: stop.claim.claimRef,
      observation: await physicalProof(f, { state: "unbound" }, "absent"),
      outcome: "cancelled",
    });
    expect(await f.dispatch("eb.execution.reconcile", f.host, reconcile)).toMatchObject({ executionTerminal: true, runStatus: "cancelled" });
    const jobRow = await f.driver.get("SELECT status,active_run_ref,next_attempt_at FROM eb_jobs WHERE job_id=?", r.execution.jobId);
    expect(jobRow).toEqual({ status: "queued", active_run_ref: null, next_attempt_at: null });
    const caseRow = await f.driver.get("SELECT phase FROM eb_review_cases WHERE review_case_id=?", r.query.reviewCaseId);
    expect(caseRow.phase).toBe("awaiting_audit");
    // 重新 claim 必须成功并生成新的 Run
    const nextExecution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: r.execution.jobId });
    expect(nextExecution.fence.runId).not.toBe(r.execution.fence.runId);
    expect((await f.driver.get("SELECT status,active_run_ref FROM eb_jobs WHERE job_id=?", r.execution.jobId))).toEqual({ status: "running", active_run_ref: nextExecution.fence.runId });
  });
}, 30_000);

test("reconcile 对已开始执行的 review 任务 fail-closed 标记 unknown 与 manual_review 禁止重放", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
    const { claimEbStop, physicalProof, signEbPhysical } = await import("../../core/test/helpers/ez-buddy.mjs");
    const stop = await claimEbStop(f, { execution: r.execution });
    const reconcile = signEbPhysical("eb.execution.reconcile", {
      ...await currentEbManager(f),
      requestId: uuidv7(),
      fence: r.execution.fence,
      effectId: stop.target.effectId,
      claimRef: stop.claim.claimRef,
      observation: await physicalProof(f, { state: "unbound" }, "absent"),
      outcome: "cancelled",
    });
    expect(await f.dispatch("eb.execution.reconcile", f.host, reconcile)).toMatchObject({ executionTerminal: true, runStatus: "cancelled" });
    const jobRow = await f.driver.get("SELECT status,active_run_ref,next_attempt_at FROM eb_jobs WHERE job_id=?", r.execution.jobId);
    expect(jobRow).toEqual({ status: "failed", active_run_ref: null, next_attempt_at: null });
    const revRow = await f.driver.get("SELECT status FROM eb_reviewer_executions WHERE engagement_id=? AND execution_id=?", f.engagementId, r.input.executionId);
    expect(revRow.status).toBe("unknown");
    const caseRow = await f.driver.get("SELECT phase FROM eb_review_cases WHERE review_case_id=?", r.query.reviewCaseId);
    expect(caseRow.phase).toBe("manual_review");
    const assignRow = await f.driver.get("SELECT phase FROM eb_assignments WHERE assignment_id=?", r.snapshot.assignmentId);
    expect(assignRow.phase).toBe("manual_review");
  });
}, 30_000);

test("reconcile 释放 board 任务行；retester 不再允许行政入队", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const { claimEbStop, physicalProof, readyEbAuthority, signEbPhysical } = await import("../../core/test/helpers/ez-buddy.mjs");
    await readyEbAuthority(f);
    // Retester 只能经 eb.retester.request -> eb.retester.dispatch 正式分派（见 retester-assignment-closure.test.ts）
    const retesterAuth = await f.dispatch("eb.processing.authorize", f.operator, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      roles: ["retester"],
      sourceRefs: [],
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
      policyDigest: policyDigest,
      approvalRef: "测试批准模型",
    });
    const retesterInput = { source: "reconcile-retester", isolation: { isolationProfile: "clean_verify", inheritCookies: false, inheritSession: false, inheritFilesystem: false } };
    await expect(f.dispatch("eb.job.enqueue", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), kind: "retester", input: retesterInput, inputDigest: sha(retesterInput),
      processingAuthorizationRef: retesterAuth.processingAuthorizationRef, budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
    })).rejects.toMatchObject({ code: "authorization_error" });
    for (const [kind, role, extra, needsApproval] of [
      ["board", "board", {}, false],
    ] as const) {
      const auth = await f.dispatch("eb.processing.authorize", f.operator, {
        engagementId: f.engagementId,
        requestId: uuidv7(),
        roles: [role],
        sourceRefs: [],
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
        policyDigest: policyDigest,
        ...(needsApproval ? { approvalRef: "测试批准模型" } : {}),
      });
      const input = { source: `reconcile-${kind}`, ...extra };
      const job = await f.dispatch("eb.job.enqueue", f.host, {
        engagementId: f.engagementId,
        requestId: uuidv7(),
        kind,
        input,
        inputDigest: sha(input),
        processingAuthorizationRef: auth.processingAuthorizationRef,
        budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
      });
      const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
      const stop = await claimEbStop(f, { execution });
      const reconcile = signEbPhysical("eb.execution.reconcile", {
        ...await currentEbManager(f),
        requestId: uuidv7(),
        fence: execution.fence,
        effectId: stop.target.effectId,
        claimRef: stop.claim.claimRef,
        observation: await physicalProof(f, { state: "unbound" }, "absent"),
        outcome: "cancelled",
      });
      expect(await f.dispatch("eb.execution.reconcile", f.host, reconcile)).toMatchObject({ executionTerminal: true, runStatus: "cancelled" });
      const jobRow = await f.driver.get("SELECT status,active_run_ref,next_attempt_at FROM eb_jobs WHERE job_id=?", job.jobId);
      expect(jobRow).toEqual({ status: "failed", active_run_ref: null, next_attempt_at: null });
    }
  });
}, 30_000);

test("manual_review 残余显式处置后解除 unknown Reviewer 封板死锁并排除未审核报告，begun 仍阻断", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f);
    const begun = await f.dispatch("eb.review.execution.begin", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      executionId: r.input.executionId,
      execution: r.execution,
    });
    await f.dispatch("eb.review.execution.unknown", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      executionId: r.input.executionId,
      expectedRevision: begun.revision,
      reason: "模型缺少 JSON 结果",
    });
    const { claimEbStop, physicalProof, signEbPhysical } = await import("../../core/test/helpers/ez-buddy.mjs");
    const stop = await claimEbStop(f, { execution: r.execution });
    const reconcile = signEbPhysical("eb.execution.reconcile", {
      ...await currentEbManager(f),
      requestId: uuidv7(),
      fence: r.execution.fence,
      effectId: stop.target.effectId,
      claimRef: stop.claim.claimRef,
      observation: await physicalProof(f, { state: "unbound" }, "absent"),
      outcome: "cancelled",
    });
    await f.dispatch("eb.execution.reconcile", f.host, reconcile);
    // 确认 Solver 原执行也已物理停止（与真实场景一致：report.accept 后宿主已停止 Solver 容器）
    const solverFence = r.snapshot.solverFence;
    const solverLaunch = await f.driver.get(
      "SELECT fence_body,manager_epoch,identity_body,identity_hash FROM eb_runtime_effects WHERE engagement_id=? AND run_id=? AND kind='launch'",
      f.engagementId, solverFence.runId,
    );
    if (solverLaunch) {
      const updatedStop = await f.driver.run(
        "UPDATE eb_runtime_effects SET status='applied',receipt_ref=?,applied_at=? WHERE engagement_id=? AND run_id=? AND attempt_id=? AND kind='stop'",
        `receipt:${uuidv7()}`, new Date().toISOString(), f.engagementId, solverFence.runId, solverFence.attemptId,
      );
      if (updatedStop.changes === 0) {
        await f.driver.run(
          "INSERT INTO eb_runtime_effects(effect_id,engagement_id,assignment_id,run_id,attempt_id,fence_body,kind,status,manager_epoch,request_revision,identity_body,identity_hash,idempotency_key,receipt_ref,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          uuidv7(), f.engagementId, r.snapshot.assignmentId, solverFence.runId, solverFence.attemptId, solverLaunch.fence_body,
          "stop", "applied", solverLaunch.manager_epoch, 1, solverLaunch.identity_body, solverLaunch.identity_hash,
          `stop:${solverFence.attemptId}`, `receipt:${uuidv7()}`, new Date().toISOString(),
        );
      }
    }

    // 1) 未处置 manual_review 残余前，preflight 必须继续阻断（fail-closed）
    let control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    const preBefore = await f.dispatch("eb.finalization.preflight", f.host, {
      engagementId: f.engagementId,
      expectedRevision: control.revision,
      executionGeneration: control.executionGeneration,
    });
    expect(preBefore.blockers).toContain(`conflict:独立审核执行尚未收敛：${r.input.executionId}`);

    // 2) 显式处置 assignment 与 review_case 两个 terminal 残余
    for (const residual of preBefore.residuals.filter((x: { kind: string; dispositionStatus: string }) => x.kind === "terminal" && x.dispositionStatus === "not_disposed")) {
      control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
      await f.dispatch("eb.residual.disposition", f.operator, {
        engagementId: f.engagementId,
        requestId: uuidv7(),
        expectedRevision: control.revision,
        kind: residual.kind,
        subjectId: residual.subjectId,
        subjectRevision: residual.subjectRevision,
        reason: "Reviewer 输出无效进入 manual_review，操作员保留限制披露",
        evidenceRefs: [r.snapshot.reportArtifactRef],
        limitations: ["该分派未经完整独立审核，不纳入已验证主体"],
        approvedPolicyDigest: String((await f.store.get((await f.store.get(f.engagementId)).scope_ref)).policy_digest),
        expiresAt: null,
      });
    }

    // 3) 处置后 preflight 不再因该 unknown Reviewer 阻断
    control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    const preAfter = await f.dispatch("eb.finalization.preflight", f.host, {
      engagementId: f.engagementId,
      expectedRevision: control.revision,
      executionGeneration: control.executionGeneration,
    });
    expect(preAfter.blockers.some((b: string) => b.includes("独立审核执行尚未收敛"))).toBe(false);
    expect(preAfter.blockers.some((b: string) => b.startsWith("residual_incomplete:"))).toBe(false);

    // 4) 若存在 status='begun' 的 Reviewer 执行，即使 review_case 已处置仍必须阻断
    await f.driver.run(
      "UPDATE eb_reviewer_executions SET status='begun' WHERE engagement_id=? AND execution_id=?",
      f.engagementId,
      r.input.executionId,
    );
    const preBegun = await f.dispatch("eb.finalization.preflight", f.host, {
      engagementId: f.engagementId,
      expectedRevision: control.revision,
      executionGeneration: control.executionGeneration,
    });
    expect(preBegun.blockers.some((b: string) => b.includes(`独立审核执行尚未收敛：${r.input.executionId}`))).toBe(true);
    await f.driver.run(
      "UPDATE eb_reviewer_executions SET status='unknown' WHERE engagement_id=? AND execution_id=?",
      f.engagementId,
      r.input.executionId,
    );
  });
}, 30_000);
