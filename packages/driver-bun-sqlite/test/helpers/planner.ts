import { join } from "node:path";
import { createPrincipal, uuidv7, digest } from "../../../core/dist/index.js";
import { uploadEbArtifact, completeEbRecovery, signedReceipt } from "../../../core/test/helpers/ez-buddy.mjs";

export async function preparePlannerWorkbench(f, count = 1, concurrencyLimit = 1, options: { promptDigest?: string; assetCount?: number; credential?: boolean } = {}) {
  const engagement = await f.dispatch("eb.engagement.create", f.operator, { requestId: uuidv7(), expectedRevision: 0, name: "覆盖项目", clientProjectId: "客户一", testWindow: { startsAt: new Date(Date.now()-60000).toISOString(), endsAt: new Date(Date.now()+3600000).toISOString() }, authorizationMaterialRefs: [], roeRefs: [] });
  const engagementId = engagement.engagementId;
  const actor = createPrincipal("operator", f.operator.id, engagementId);
  const host = createPrincipal("host", f.host.id, engagementId);
  const call = (op, body) => f.dispatch(op, actor, { engagementId, ...body });
  const query = () => call("eb.engagement.query", {});
  const assets = await call("eb.asset.put", { requestId: uuidv7(), expectedRevision: 1, assets: Array.from({ length: options.assetCount ?? 1 }, (_, i) => ({ kind: "url", canonicalTarget: `http://127.0.0.1/${i}`, tags: [] })) });
  const items = await call("eb.test-item.put", { requestId: uuidv7(), expectedRevision: assets.revision, testItems: Array.from({ length: count }, (_, index) => ({ actionCategory: "读取", applicableAssetIds: assets.assets.map(a => a.assetId), acceptanceCriteria: [`保留响应${index}`], requiredEvidenceKinds: ["http"], riskTags: [] })) });
  let credentialRef: string | undefined;
  if (options.credential) {
    const credentialSession = "规划批准凭据";
    await f.dispatch("artifact.session.bind", host, { engagement_id: engagementId, session_id: credentialSession, root: join(f.contentRoot, "credentials", engagementId), mode: "host-session" });
    credentialRef = (await uploadEbArtifact({ ...f, engagementId }, credentialSession, JSON.stringify({ credential: "规划命名凭据" }), host, { category: "task_credential" })).content_ref;
  }
  const scopeInput = { assetIds: assets.assets.map(a => a.assetId), excludedTargets: [], allowedActionCategories: ["读取"], forbiddenActions: ["destructive"], allowedProtocols: ["http"], allowedPorts: [80], validFrom: engagement.testWindow.startsAt, validUntil: null, credentialUseRule: credentialRef ? { mode: "named_refs_only", allowedRefs: [credentialRef] } : { mode: "none", allowedRefs: [] }, sourceRefs: [], transportPolicy: { methods: ["GET", "POST"], dns: { require_pinned_addresses: true, reject_private_addresses: false, max_addresses: 1 }, redirects: { max_hops: 0, same_scope_only: true } } };
  const request = { engagementId, requestId: uuidv7(), expectedRevision: items.revision, revision: scopeInput };
  const { buildScopeArtifact } = await import("../../../core/dist/index.js");
  const bytes = buildScopeArtifact(engagement, assets.assets, request, actor.id);
  const session = "范围约束正文";
  await f.dispatch("artifact.session.bind", host, { engagement_id: engagementId, session_id: session, root: join(f.contentRoot, engagementId), mode: "host-session" });
  const artifact = await uploadEbArtifact({ ...f, engagementId }, session, bytes, host);
  const scope = await call("eb.scope.commit", { ...request, artifactRef: artifact.content_ref, artifactVersion: artifact.version });
  const deadlineAt = new Date(Date.now()+600000).toISOString();
  const plan = await call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: scope.revision, revision: { testItemIds: items.testItems.map((i) => i.testItemId), priorities: items.testItems.map((i) => ({ testItemId: i.testItemId, priority: 1 })), plannerPolicy: { promptDigest: options.promptDigest ?? `sha256:${"a".repeat(64)}`, modelRef: `sha256:${"b".repeat(64)}` }, providerApproval: { approvalRef: "测试批准模型", modelDigest: `sha256:${"b".repeat(64)}`, endpointDigest: `sha256:${"c".repeat(64)}`, rateVersion: "测试费率一", currency: "USD", contextLimit: 10000, maxOutputTokens: 1000, thinking: "required" }, concurrencyLimit, budgets: { deadlineAt, tokenLimit: 10000, bytesLimit: 100000, costLimitMicros: 500000, currency: "USD" }, autoDispatch: true, pausePolicy: { onBudgetExhausted: "pause", onScopeExpiry: "pause" } } });
  const projected = await call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: plan.revision, scopeRevision: scope.scope.scopeRevision, planRevision: plan.plan.planRevision });
  await f.dispatch("eb.engagement.activate", f.operator, { engagementId, requestId: uuidv7(), expectedRevision: projected.revision, expectedSlotRevision: 0 });
  const activated = await f.dispatch("eb.authority.activate", host, { ...f.activation(), engagementId });
  await completeEbRecovery(f, engagementId, host);
  const context = { engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
  const ready = await f.dispatch("eb.authority.ready", host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context) });
  const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
  const solver = await call("eb.processing.authorize", { requestId: uuidv7(), roles: ["solver"], sourceRefs: [], expiresAt: deadlineAt, budget, policyDigest: digest({ purpose: "solver" }), approvalRef: "测试批准模型" });
  const policy = { version: "eb.planner.input-policy/1", scopeRevision: scope.scope.scopeRevision, planRevision: plan.plan.planRevision, ...plan.plan.plannerPolicy, solverProcessingAuthorizationRef: solver.processingAuthorizationRef };
  const authorizationInput = { requestId: uuidv7(), roles: ["planner"], sourceRefs: [], expiresAt: deadlineAt, budget, policyDigest: digest(policy), approvalRef: "测试批准模型", plannerSnapshotPolicy: policy };
  return { projected, ready, budget, solver, policy, authorizationInput, engagement, engagementId, actor, host, assets, items, scope, plan, artifact, bytes, credentialRef, query, call, request };
}

export async function createPlannerAssignment(f, p, cellIndex = 0) {
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  return f.dispatch("eb.assignment.create", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: control.revision, taskManifest: { title: "快照中的真实分派", objective: "仅批准范围", acceptanceCriteria: ["保留响应"], coverageManifestRef: p.projected.manifestRef, coverageCellRefs: [p.projected.bindings[cellIndex].cellId], credentialRefs: [], sourceRefs: [] }, scopeRevision: p.scope.scope.scopeRevision, deadlineAt: p.plan.plan.budgets.deadlineAt, budget: p.budget, processingAuthorizationRef: p.solver.processingAuthorizationRef });
}

export async function collectPlannerPages(f, p, first) {
  const pages = [first];
  while (pages.at(-1).nextCursor) {
    const prior = pages.at(-1);
    pages.push(await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: first.header.snapshotId, snapshotDigest: first.header.snapshotDigest, cursor: prior.nextCursor }));
  }
  return { pages, items: pages.flatMap(page => page.items) };
}
