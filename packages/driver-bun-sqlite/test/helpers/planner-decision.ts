import { createPrincipal, uuidv7, digest, providerRequestDigest, serializeOrderedPlannerPrompt } from "../../../core/dist/index.js";
import { uploadEbArtifact } from "../../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench, collectPlannerPages } from "./planner.js";
import { join } from "node:path";

export const PLANNER_SYSTEM = "你是只读规划器，只返回一次受限 JSON 决定。";

export async function prepareQueuedDecision(f, options = {}) {
  const system = PLANNER_SYSTEM;
  const p = await preparePlannerWorkbench(f, options.count ?? 1, options.concurrencyLimit ?? 1, { promptDigest: digest(system), assetCount: options.assetCount, ...(options.credential ? { credential: true } : {}) });
  p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
  await options.beforeTick?.(f, p);
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const queued = await f.dispatch("eb.planner.tick", p.host, { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest });
  return { p, queued, system };
}

export async function prepareDecisionFor(f, p, kind = "dispatch", options = {}, existing) {
  const system = PLANNER_SYSTEM;
  p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
  let queued = existing;
  if (!queued) {
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const current = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    queued = await f.dispatch("eb.planner.tick", p.host, { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: current.managerEpoch, recoveryIncarnation: current.recoveryIncarnation, executionGeneration: current.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest });
  }
  const first = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 2 });
  const frozen = await collectPlannerPages(f, p, first);
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: queued.jobId });
  await options.afterClaim?.(f, p, execution);
  const sessionId = `规划模型-${execution.fence.attemptId}`;
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: sessionId, root: f.engagementSessionRoot(p.engagementId, sessionId), mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: p.host.id });
  let userText = serializeOrderedPlannerPrompt({ header: first.header, items: frozen.items });
  if (options.compact) {
    const sealed = await f.dispatch("eb.state.fold.seal", p.host, { version: "eb.state.fold.seal/1", engagementId: p.engagementId, requestId: uuidv7(), snapshotId: first.header.snapshotId });
    if (sealed.status !== "sealed") throw new Error(`封板未产生紧凑视图：${sealed.status}`);
    userText = sealed.prompt;
  }
  const messages = [{ role: "system", content: system, timestamp: 0 }, { role: "user", content: [{ type: "text", text: userText }], timestamp: 1 }];
  const append = (sequence, previousHash, message) => f.dispatch("eb.history.append", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, branchId: "main", sequence, previousHash, event: { type: "message_end", message } });
  const user = await append(1, null, messages[1]);
  await f.dispatch("eb.context.install", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, expectedRevision: 0, sourceWatermark: 1, messages });
  if (messages[1].content[0].text.length > 65536) throw new Error(`完整规划输入超限：${messages[1].content[0].text.length}`);
  const content = options.content ?? { kind, targets: kind === "dispatch" ? (options.targets?.(p) ?? p.assets.assets.map(a => ({ assetId: a.assetId, testItemIds: p.items.testItems.map(i => i.testItemId).reverse() })).reverse()) : [], reason: "当前冻结事实允许此决定" };
  const assistant = { role: "assistant", content: [{ type: "text", text: JSON.stringify(content) }], api: "openai-completions", provider: "合成提供方", model: "合成模型", usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 };
  const providerAttemptId = uuidv7(), approval = p.plan.plan.providerApproval;
  const begin = await f.dispatch("eb.provider.begin", p.host, { engagementId: p.engagementId, requestId: `provider:${providerAttemptId}`, providerAttemptId, jobId: execution.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest: providerRequestDigest(approval.modelDigest, messages, approval.maxOutputTokens), modelDigest: approval.modelDigest, approvalRef: approval.approvalRef, rateVersion: approval.rateVersion, currency: approval.currency, deadlineAt: execution.input.deadlineAt, reserve: { tokens: 100, bytes: 1000, costMicros: 100 } });
  const usage = { tokens: 1, inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, bytes: 1, costMicros: 1, tokenSource: "provider", byteSource: "transport", costSource: "approved_rate", rateVersion: approval.rateVersion, currency: approval.currency };
  const usageSession = `规划用量-${providerAttemptId}`;
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: usageSession, root: f.engagementSessionRoot(p.engagementId, usageSession), mode: "host-session" });
  const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, usageSession, JSON.stringify({ version: "eb.provider.usage/2", engagementId: p.engagementId, providerAttemptId, requestDigest: begin.requestDigest, modelDigest: approval.modelDigest, fence: execution.fence, outcome: "completed", terminalDigest: digest(assistant), usage }), p.host);
  await f.dispatch("eb.provider.settle", p.host, { engagementId: p.engagementId, requestId: `provider:settle:${providerAttemptId}`, providerAttemptId, expectedRevision: 0, usage: { ...usage, evidenceRef: artifact.content_ref }, outcome: "completed", terminalDigest: digest(assistant) });
  await append(2, user.hash, assistant);
  await f.dispatch("eb.context.install", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, expectedRevision: 1, sourceWatermark: 2, messages: [...messages, assistant] });
  const requestId = `planner:commit:${execution.jobId}`;
  const request = { version: "eb.planner.commit/1", engagementId: p.engagementId, requestId, execution, decision: { version: 1, requestId, engagementId: p.engagementId, expectedRevision: execution.input.controlRevision, snapshotDigest: execution.input.snapshotDigest, scopeRevision: execution.input.scopeRevision, planRevision: execution.input.planRevision, ...content, policyDigest: execution.input.policyDigest }, modelEvidence: { providerAttemptId, sessionId, inputContextRevision: 1, outputContextRevision: 2, assistantSequence: 2 } };
  return { p, request, assistant, begin, messages, artifact, usage };
}

export async function prepareDecision(f, kind = "dispatch", options = {}) {
  const { p, queued } = await prepareQueuedDecision(f, options);
  return await prepareDecisionFor(f, p, kind, options, queued);
}

/** 测试 helper：显式完成一次 model_audit 作业并调用 eb.audit.observation.complete 推进权威审计水位至当前可审计业务事件水位。 */
export async function completeModelAuditWatermark(f, p) {
  const barrier = await f.dispatch("eb.audit.observation.barrier", p.host, { engagementId: p.engagementId });
  const targetWatermark = Number(barrier.auditableEventWatermark ?? 0);
  const currentWatermark = Number(barrier.auditedWatermark ?? 0);
  if (targetWatermark <= currentWatermark) return barrier;
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const scopeRes = await f.dispatch("eb.scope.query", p.host, { engagementId: p.engagementId });
  const scopeRevision = String(scopeRes.projection.scopeRevision);
  const board = await f.dispatch("eb.board.open", p.host, {
    engagementId: p.engagementId,
    scopeId: "observer-audit:engagement",
    assignmentId: null,
    executionGeneration: control.executionGeneration,
  });
  const auth = await f.dispatch("eb.processing.authorize", f.operator, {
    engagementId: p.engagementId,
    requestId: uuidv7(),
    roles: ["board"],
    sourceRefs: [],
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
    policyDigest: digest({ lane: "model_audit_test_helper", targetWatermark }),
    subjectPrincipal: p.host.id,
  });
  const eventFrom = Math.max(1, Number(board.processedWatermark ?? 0) + 1);
  const auditInput = {
    engagementId: p.engagementId,
    scopeId: "observer-audit:engagement",
    assignmentId: null,
    executionGeneration: control.executionGeneration,
    baseRevision: board.revision,
    assignmentRevision: 1,
    eventFrom,
    eventThrough: targetWatermark,
    sourceRefs: [{ ref: `domain-event:${targetWatermark}`, hash: digest(`ev-${targetWatermark}`), watermark: targetWatermark, visibility: "shared", assignmentId: null }],
    policyRevision: "board/1",
    board,
    observation: { phase: "model_audit", scopeRevision },
    processingAuthorizationRef: auth.processingAuthorizationRef,
    budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
  };
  const job = await f.dispatch("eb.job.enqueue", p.host, {
    engagementId: p.engagementId,
    requestId: `model-audit-helper:${control.executionGeneration}:${targetWatermark}:${uuidv7()}`,
    kind: "board",
    input: auditInput,
    inputDigest: digest(auditInput),
    processingAuthorizationRef: auth.processingAuthorizationRef,
    budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
  });
  const exec = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: job.jobId });
  await f.dispatch("eb.job.commit", p.host, {
    engagementId: p.engagementId,
    requestId: uuidv7(),
    execution: exec,
    result: { mode: "NO_CHANGE", processedWatermark: targetWatermark },
  });
  return await f.dispatch("eb.audit.observation.complete", p.host, {
    engagementId: p.engagementId,
    requestId: uuidv7(),
    jobId: job.jobId,
    eventThrough: targetWatermark,
  });
}
