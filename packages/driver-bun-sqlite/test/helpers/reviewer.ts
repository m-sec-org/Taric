import { digest, uuidv7 } from "@taric/core";
import { ackEbEffect, createEbAssignment, currentEbManager, prepareEbReport, uploadEbArtifact } from "../../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof import("../../core/test/helpers/ez-buddy.mjs").withEbAuthority>[0]>[0];
export const sha = (value: unknown) => digest(value);
const policyDigest = sha({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

/** 走完 报告受理 -> 审核冻结 -> 分片审核输入 的真实链路；可传入既有分派（如 retester 分派）。 */
export async function readyReview(f: Fixture, options: { criteria?: string[]; assignment?: Record<string, unknown> } = {}) {
  const criteria = options.criteria ?? ["只访问回环目标"];
  const report = await prepareEbReport(f, { assignment: (options.assignment ?? await createEbAssignment(f, { acceptanceCriteria: criteria })) as never });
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
    expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest,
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
      manifestHash: snapshot.taskManifestHash, policyDigest, itemIds,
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

export type ReviewVerdictKind = "verified" | "blocked" | "missing" | "unsupported" | "contradictory";

/** 在 readyReview 之后提交分片审核结果并构造可 apply 的 stop 决策请求（物理停止结果 absent）。 */
export async function stoppedDecision(f: Fixture, verdicts: readonly ReviewVerdictKind[], assignment?: Record<string, unknown>) {
  const r = await readyReview(f, { criteria: verdicts.map((_, index) => `审核项${index + 1}`), ...(assignment ? { assignment } : {}) });
  const { request } = await applyStopDecision(f, r, verdicts);
  return { assignment: (await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId })), snapshot: r.snapshot, request };
}

/** 对 readyReview 的结果按给定判定提交分片审核并直接 apply stop 决策，返回决策回执。 */
export async function applyStopDecision(f: Fixture, r: Awaited<ReturnType<typeof readyReview>>, verdicts: readonly ReviewVerdictKind[]) {
  await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
  const result = { ...r.result, items: r.result.items.map((item, index) => ({ ...item, verdict: verdicts[index]! })) };
  await f.dispatch("eb.review.execution.result", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, expectedRevision: 0, result });
  const current = await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId });
  const target = { ...await currentEbManager(f), effectId: r.accepted.stopEffectId, runId: r.snapshot.solverFence.runId, fence: r.snapshot.solverFence, kind: "stop" as const };
  const claim = await f.dispatch("eb.effect.claim", f.host, { ...target, requestId: uuidv7() });
  const ack = await ackEbEffect(f, target, claim, { state: "unbound" }, "absent");
  const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: r.snapshot.assignmentId, reviewCaseId: r.query.reviewCaseId, snapshotHash: r.frozen.snapshotHash, reason: "按真实审核结论停止" };
  const request = {
    engagementId: f.engagementId, requestId: uuidv7(), expectedAssignmentRevision: current.revision, decision,
    physicalStop: { ...ack.request.proof.observation, assignmentId: r.snapshot.assignmentId, decisionId: decision.decisionId, runId: r.snapshot.solverFence.runId, attemptId: r.snapshot.solverFence.attemptId, generation: r.snapshot.solverFence.generation, managerEpoch: r.snapshot.solverFence.managerEpoch },
  };
  return { assignment: current, snapshot: r.snapshot, request, receipt: await f.dispatch("eb.assignment.decision.apply", f.host, request) };
}
