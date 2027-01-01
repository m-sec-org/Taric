import { join } from "node:path";
import { buildScopeArtifact, createPrincipal, uuidv7, digest } from "../../../core/dist/index.js";
import { completeEbRecovery, signedReceipt, uploadEbArtifact } from "../../../core/test/helpers/ez-buddy.mjs";

export async function prepareToolExecution(f, options: { credential?: boolean; freezeCredentials?: boolean } = {}) {
  const engagement = await f.dispatch("eb.engagement.create", f.operator, { requestId: uuidv7(), expectedRevision: 0, name: "工具范围项目", clientProjectId: "客户一", testWindow: { startsAt: new Date(Date.now() - 60000).toISOString(), endsAt: new Date(Date.now() + 3600000).toISOString() }, authorizationMaterialRefs: [], roeRefs: [] });
  const engagementId = engagement.engagementId;
  const actor = createPrincipal("operator", f.operator.id, engagementId), host = createPrincipal("host", f.host.id, engagementId, ["work", "read", "propose", "content", "provider_read"]);
  const call = (operation, input) => f.dispatch(operation, actor, { engagementId, ...input });
  const assets = await call("eb.asset.put", { requestId: uuidv7(), expectedRevision: 1, assets: [{ kind: "url", canonicalTarget: "http://approved.example/", tags: [] }, { kind: "url", canonicalTarget: "http://second.example/", tags: [] }] });
  const items = await call("eb.test-item.put", { requestId: uuidv7(), expectedRevision: assets.revision, testItems: [{ actionCategory: "读取", applicableAssetIds: assets.assets.map(a => a.assetId), acceptanceCriteria: ["保留响应"], requiredEvidenceKinds: ["http"], riskTags: [] }] });
  const sessionId = "工具范围正文";
  await f.dispatch("artifact.session.bind", host, { engagement_id: engagementId, session_id: sessionId, root: f.engagementSessionRoot(engagementId, "tool-sessions", sessionId), mode: "host-session" });
  const source = await uploadEbArtifact({ ...f, engagementId }, sessionId, "批准的请求来源", host);
  const credential = options.credential ? await uploadEbArtifact({ ...f, engagementId }, sessionId, "测试专用凭据字节", host, { category: "task_credential" }) : undefined;
  const scopeInput = { assetIds: assets.assets.map(a => a.assetId), excludedTargets: ["excluded.approved.example"], allowedActionCategories: ["读取", "未分派检查"], forbiddenActions: ["破坏"], allowedProtocols: ["http"], allowedPorts: [80, 8080], validFrom: engagement.testWindow.startsAt, validUntil: null, credentialUseRule: { mode: "none", allowedRefs: [] }, sourceRefs: [source.content_ref], transportPolicy: { methods: ["GET"], dns: { require_pinned_addresses: true, reject_private_addresses: false, max_addresses: 1 }, redirects: { max_hops: 0, same_scope_only: true } } };
  if (credential) scopeInput.credentialUseRule = { mode: "named_refs_only", allowedRefs: [credential.content_ref] };
  const request = { engagementId, requestId: uuidv7(), expectedRevision: items.revision, revision: scopeInput };
  const artifact = await uploadEbArtifact({ ...f, engagementId }, sessionId, buildScopeArtifact(engagement, assets.assets, request, actor.id), host);
  const scope = await call("eb.scope.commit", { ...request, artifactRef: artifact.content_ref, artifactVersion: artifact.version });
  const deadlineAt = new Date(Date.now() + 600000).toISOString();
  const plan = await call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: scope.revision, revision: { testItemIds: items.testItems.map(i => i.testItemId), priorities: items.testItems.map(i => ({ testItemId: i.testItemId, priority: 1 })), plannerPolicy: { promptDigest: `sha256:${"a".repeat(64)}`, modelRef: "测试模型" }, providerApproval: { approvalRef: "测试批准模型", modelDigest: `sha256:${"b".repeat(64)}`, endpointDigest: `sha256:${"c".repeat(64)}`, rateVersion: "测试费率一", currency: "USD", contextLimit: 10000, maxOutputTokens: 1000, thinking: "required" }, concurrencyLimit: 1, budgets: { deadlineAt, tokenLimit: 10000, bytesLimit: 100000, costLimitMicros: 500000, currency: "USD" }, autoDispatch: true, pausePolicy: { onBudgetExhausted: "pause", onScopeExpiry: "pause" } } });
  const projection = await call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: plan.revision, scopeRevision: scope.scope.scopeRevision, planRevision: plan.plan.planRevision });
  await f.dispatch("eb.engagement.activate", f.operator, { engagementId, requestId: uuidv7(), expectedRevision: projection.revision, expectedSlotRevision: 0 });
  const activated = await f.dispatch("eb.authority.activate", host, { ...f.activation(), engagementId });
  await completeEbRecovery(f, engagementId, host);
  const context = { engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
  const ready = await f.dispatch("eb.authority.ready", host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context) });
  const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
  const authorized = await call("eb.processing.authorize", { requestId: uuidv7(), roles: ["solver"], sourceRefs: [source.content_ref], expiresAt: deadlineAt, budget, policyDigest: digest({ purpose: "solver" }), approvalRef: "测试批准模型" });
  const assignment = await f.dispatch("eb.assignment.create", host, { engagementId, requestId: uuidv7(), expectedRevision: ready.revision, taskManifest: { title: "工具范围分派", objective: "仅访问本资产", acceptanceCriteria: ["持久一次请求"], coverageManifestRef: projection.manifestRef, coverageCellRefs: [projection.bindings[0].cellId], credentialRefs: credential && options.freezeCredentials !== false ? [credential.content_ref] : [], sourceRefs: [source.content_ref] }, scopeRevision: scope.scope.scopeRevision, deadlineAt, budget, processingAuthorizationRef: authorized.processingAuthorizationRef });
  const execution = await f.dispatch("eb.job.claim", host, { engagementId, jobId: assignment.jobId });
  const runSessionId = `工具执行:${execution.fence.attemptId}`;

  const input = { engagementId, scopeRevision: scope.scope.scopeRevision, assetId: projection.bindings[0].assetId, actionKind: "读取", target: assets.assets.find(a => a.assetId === projection.bindings[0].assetId).canonicalTarget, port: 80, credentialRef: null, sourceRefs: [source.content_ref], fence: execution.fence, processingAuthorizationRef: authorized.processingAuthorizationRef, method: "GET", requestDigest: digest({ request: "固定完整请求" }) };
  const requestId = uuidv7(), expiresAt = new Date(Date.now() + 30000).toISOString();
  const begin = { engagementId, permit: { effectId: `${execution.fence.runId}:${requestId}`, requestId, requestDigest: input.requestDigest, runId: execution.fence.runId, fence: execution.fence, scopeRevision: input.scopeRevision, scopeInput: input, admission: { policyDigest: scope.scope.digest, scopeRevision: input.scopeRevision, permitId: uuidv7(), requestDigest: input.requestDigest, fence: execution.fence, expiresAt }, reservation: { tokens: 1, bytes: 100, costMicros: 0, deadlineAt: expiresAt } } };
  return { engagement, engagementId, actor, host, call, assets, scope, plan, source, credential, sessionId, runSessionId, assignment, execution, input, begin };
}

export async function toolReceipt(f, p, edit = (value) => value) {
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: p.runSessionId, root: f.engagementSessionRoot(p.engagementId, `执行-${p.execution.fence.attemptId}`), mode: "run-bound", work_run_id: p.execution.fence.runId, attempt_id: p.execution.fence.attemptId, generation: p.execution.fence.generation, owner_host: p.execution.fence.owner });
  const usage = { byteSource: "transport", requestBytes: 3, responseBytes: 4 };
  const envelope = { version: "eb.http.evidence/1", engagementId: p.engagementId, jobId: p.assignment.jobId, fence: p.execution.fence, requestId: p.begin.permit.requestId, requestDigest: p.input.requestDigest, request: { method: p.input.method, url: p.input.target, byteLength: 3, bodyHash: digest("req") }, response: { status: 200, location: null, byteLength: 4, bodyHash: digest("body"), mediaType: "text/plain", charset: "utf-8", text: "body" }, usage, network: { address: "127.0.0.1", family: 4, port: p.input.port, resolvedAt: new Date().toISOString(), connectedAt: new Date().toISOString() } };
  const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, p.runSessionId, JSON.stringify(edit(envelope)), p.host);
  return { effectId: p.begin.permit.effectId, requestId: p.begin.permit.requestId, requestDigest: p.input.requestDigest, usage, result: { status: 200, location: null, finalUrl: p.input.target, body: { kind: "text", mediaType: "text/plain", charset: "utf-8", text: "body", byteLength: 4, artifactRef: artifact.content_ref } } };
}
