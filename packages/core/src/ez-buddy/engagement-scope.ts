import type { Asset, AssetInput, CommitScopeInput, CommitTestPlanInput, EbPrincipal, EngagementRecord, EbScopeRevision, ProviderApproval, TestItem, TestPlanRevision, JsonValue } from "@taric/schemas";
import type { EzBuddyConfiguration } from "./types.js";
import type { ArtifactContentStore } from "../artifact-content-store.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { normalizeScopePolicy } from "../scope-revision.js";
import { uuidv7 } from "../identity.js";
import { canonicalJson, digest } from "./digest.js";
import { productEngagement, productWrite } from "./engagement.js";
import { transactionStore } from "./transaction.js";
import type { EbTransaction } from "./transaction.js";

export const DEFAULT_TRANSPORT_POLICY = Object.freeze({ methods: ["GET"], dns: { require_pinned_addresses: true, reject_private_addresses: false, max_addresses: 1 }, redirects: { max_hops: 0, same_scope_only: true } });
export function nativeScopePolicy(engagement: EngagementRecord, assets: Asset[], revision: CommitScopeInput["revision"]) {
  const targets = revision.assetIds.map(id => {
    const asset = assets.find(a => a.assetId === id);
    if (!asset) throw new DomainError("validation_error", "范围引用了不存在的同项目资产");
    return asset.kind === "url" || asset.kind === "service" ? new URL(asset.canonicalTarget).hostname.replace(/^\[|\]$/g, "") : asset.canonicalTarget;
  });
  const starts = Math.max(Date.parse(engagement.testWindow.startsAt), Date.parse(revision.validFrom));
  const ends = Math.min(Date.parse(engagement.testWindow.endsAt), revision.validUntil === null ? Infinity : Date.parse(revision.validUntil));
  if (!Number.isFinite(starts) || !Number.isFinite(ends) || starts >= ends) throw new DomainError("validation_error", "范围与项目有效窗口没有交集");
  return normalizeScopePolicy({
    allowed_targets: [...new Set(targets)].sort(),
    excluded_targets: revision.excludedTargets,
    protocols: revision.allowedProtocols,
    ports: revision.allowedPorts.map(port => ({ from: port, to: port })),
    ...revision.transportPolicy,
    valid_from: new Date(starts).toISOString(),
    valid_until: new Date(ends).toISOString(),
    ...(revision.executionPolicy !== undefined ? { execution_policy: revision.executionPolicy } : {}),
    ...(revision.commandPolicy !== undefined ? { command_policy: revision.commandPolicy } : {}),
  });
}
export function buildScopeArtifact(engagement: EngagementRecord, assets: Asset[], input: Omit<CommitScopeInput, "artifactRef" | "artifactVersion">, operatorId: string): string {
  return canonicalJson({ format: "ez-buddy-scope-constraints/1", source: "运行约束，不构成外部授权材料，不代表已确认授权", engagementId: engagement.engagementId, operatorId, requestId: input.requestId, expectedRevision: input.expectedRevision, revision: input.revision, policy: nativeScopePolicy(engagement, assets, input.revision), authorizationMaterialRefs: engagement.authorizationMaterialRefs, roeRefs: engagement.roeRefs } as unknown as JsonValue);
}
export async function queryAssets(tx: EbTransaction, engagementId: string): Promise<Asset[]> {
  const rows = await tx.sql.all<{ body: string }>("SELECT body FROM records WHERE engagement_id=? AND kind='resource' ORDER BY id", engagementId);
  const engagement = await productEngagement(transactionStore(tx), tx.sql, engagementId);
  const projection = engagement.currentPlanRevision ? await tx.sql.get<{ manifest_ref: string }>("SELECT manifest_ref FROM eb_coverage_projections WHERE engagement_id=? AND plan_revision=?", engagementId, engagement.currentPlanRevision) : undefined;
  const { queryCoverage } = await import("./engagement-coverage.js");
  const bindings = projection ? (await queryCoverage(tx, engagementId, engagement.currentScopeRevision!, engagement.currentPlanRevision!)).bindings : [];
  const assignments = await tx.sql.all<{ assignment_id: string; task_manifest: string }>("SELECT assignment_id,task_manifest FROM eb_assignments WHERE engagement_id=? ORDER BY assignment_id DESC", engagementId);
  return rows.flatMap(row => {
    const record = JSON.parse(row.body);
    if (!record.eb_asset) return [];
    const cells = bindings.filter(c => c.assetId === record.id);
    const status = cells.some(c => c.status === "blocked") ? "blocked" : cells.some(c => c.status === "in_progress") ? "in_progress" : !cells.length || cells.some(c => c.status === "pending") ? "pending" : "tested";
    return [{ ...record.eb_asset, assetId: record.id, tags: record.tags, scopeRevision: engagement.currentScopeRevision, coverageManifestRef: projection?.manifest_ref ?? null, coverageStatus: status, lastAssignmentId: assignments.find(a => { const manifest = JSON.parse(a.task_manifest) as { coverageCellRefs?: string[]; species?: string; assetScope?: string[] }; const cellRefs = Array.isArray(manifest.coverageCellRefs) ? manifest.coverageCellRefs : []; return cellRefs.some(id => cells.some(c => c.cellId === id)) || (manifest.species === "adaptive" && Array.isArray(manifest.assetScope) && manifest.assetScope.includes(record.id)); })?.assignment_id ?? null } as Asset];
  });
}
export async function putAssets(tx: EbTransaction, actor: EbPrincipal, input: { requestId: string; expectedRevision: number; assets: AssetInput[] }) {
 return productWrite(tx, actor, "eb.asset.put", input, async (_record, metadata) => {
  const store = transactionStore(tx);
  const ids: string[] = [];
  for (const asset of input.assets) {
    let target = asset.canonicalTarget;
    if (["url", "service"].includes(asset.kind)) {
      let url: URL; try { url = new URL(target); } catch { throw new DomainError("validation_error", "资产 URL 无效"); }
      if (!url.hostname || url.username || url.password || url.hash) throw new DomainError("validation_error", "资产 URL 不能包含凭据或片段");
      target = url.href;
    } else if (!target.trim() || target !== target.trim() || target.includes("/")) throw new DomainError("validation_error", "资产主机名无效");
    const old = asset.assetId ? await store.get(asset.assetId) : undefined;
    if (asset.assetId && (!old || old.kind !== "resource" || old.engagement_id !== actor.engagementId || !old.eb_asset)) throw new DomainError("validation_error", "资产不属于当前项目");
    const data = { engagement_id: actor.engagementId, kind: "resource", asset_type: asset.kind === "url" ? "endpoint" : asset.kind === "ip" ? "host" : asset.kind, identity: { target }, tags: asset.tags, revision: Number(old?.revision ?? 0)+1, eb_asset: { kind: asset.kind, canonicalTarget: target } };
    const saved = old ? await store.commit({ ...old, ...data }, "L2", undefined, { operation: "eb.asset.put", principal: actor.id }, true, Number(old.version)) : await store.createRecord(data, "L2");
    ids.push(saved.id);
  }
  metadata.currentScopeRevision = null; metadata.currentPlanRevision = null; if (metadata.status !== "paused") metadata.status = "draft";
  return { assets: (await queryAssets(tx, actor.engagementId)).filter(a => ids.includes(a.assetId)) };
 });
}
export async function queryTestItems(tx: EbTransaction, engagementId: string, planRevision?: string): Promise<TestItem[]> {
 if (planRevision) {
  const plan = await queryPlan(tx, engagementId, planRevision);
  const items: TestItem[] = [];
  for (const testItemId of plan.testItemIds) {
   const historical = await tx.sql.get<{ body: string }>("SELECT body FROM eb_test_item_versions WHERE engagement_id=? AND test_item_id=? AND version=?", engagementId, testItemId, plan.testItemVersions[testItemId]);
   if (!historical) throw new DomainError("conflict", "冻结计划对应的测试项历史正文不存在");
   items.push(JSON.parse(historical.body) as TestItem);
  }
  return items;
 }
 return (await tx.sql.all<{ body: string }>("SELECT body FROM eb_test_items WHERE engagement_id=? ORDER BY test_item_id", engagementId)).map(row => JSON.parse(row.body) as TestItem);
}
export async function putTestItems(tx: EbTransaction, actor: EbPrincipal, input: { requestId: string; expectedRevision: number; testItems: (Omit<TestItem, "testItemId"> & { testItemId?: string })[] }) {
 return productWrite(tx, actor, "eb.test-item.put", input, async (_record, metadata) => {
  const assets = await queryAssets(tx, actor.engagementId);
  const result: TestItem[] = [];
  for (const item of input.testItems) {
    if (item.applicableAssetIds.some(id => !assets.some(a => a.assetId === id))) throw new DomainError("validation_error", "测试项引用了其他项目或不存在的资产");
    const old = item.testItemId ? await tx.sql.get<{ version: number }>("SELECT version FROM eb_test_items WHERE engagement_id=? AND test_item_id=?", actor.engagementId, item.testItemId) : undefined;
    if (item.testItemId && !old) throw new DomainError("validation_error", "测试项不存在");
    const saved = { ...item, testItemId: item.testItemId ?? uuidv7() };
    await tx.sql.run("INSERT INTO eb_test_items(test_item_id,engagement_id,version,body) VALUES(?,?,?,?) ON CONFLICT(test_item_id) DO UPDATE SET version=excluded.version,body=excluded.body", saved.testItemId, actor.engagementId, (old?.version ?? 0)+1, JSON.stringify(saved));
    await tx.sql.run("INSERT INTO eb_test_item_versions(engagement_id,test_item_id,version,body) VALUES(?,?,?,?)", actor.engagementId, saved.testItemId, (old?.version ?? 0)+1, JSON.stringify(saved));
    result.push(saved);
  }
  metadata.currentPlanRevision = null;
  return { testItems: result };
 });
}
export async function queryScope(tx: EbTransaction, id: string, ref?: string): Promise<EbScopeRevision> {
 const engagement = await productEngagement(transactionStore(tx), tx.sql, id);
 const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_scope_revisions WHERE engagement_id=? AND scope_revision=?", id, ref ?? engagement.currentScopeRevision);
 if (!row) throw new DomainError("validation_error", "范围修订不存在");
 return JSON.parse(row.body) as EbScopeRevision;
}
export async function commitScope(tx: EbTransaction, actor: EbPrincipal, input: CommitScopeInput, artifactStore: ArtifactContentStore) {
 return productWrite(tx, actor, "eb.scope.commit", input, async (record, metadata) => {
  const store = transactionStore(tx), engagement = await productEngagement(store, tx.sql, actor.engagementId), assets = await queryAssets(tx, actor.engagementId);
  const expected = buildScopeArtifact(engagement, assets, input, actor.id);
  const catalog = await tx.sql.get<{ session_id: string; body: string }>("SELECT session_id,body FROM artifact_catalog WHERE engagement_id=? AND content_ref=? AND version=?", actor.engagementId, input.artifactRef, input.artifactVersion);
  if (!catalog) throw new DomainError("validation_error", "范围约束正文尚未真实提交");
  const bytes: Buffer[] = [];
  let offset = 0;
  const length = Buffer.byteLength(expected);
  while (offset < length) {
    const page = await artifactStore.readBounded({ engagement_id: actor.engagementId, session_id: catalog.session_id, content_ref: input.artifactRef, offset, length: length-offset, max_response_bytes: 65536, principal_id: actor.id });
    const chunk = Buffer.from(String(page.data), "base64");
    if (!chunk.length) throw new DomainError("validation_error", "范围约束正文不完整");
    bytes.push(chunk); offset += chunk.length;
  }
  if (JSON.parse(catalog.body).byte_length !== length || Buffer.concat(bytes).toString("utf8") !== expected) throw new DomainError("validation_error", "范围约束正文与项目、操作者或提交内容不符");
  const policy = nativeScopePolicy(engagement, assets, input.revision);
  const nativeScope = await store.get(String(record.scope_ref));
  const result = await store.reviseScope({ engagement_id: actor.engagementId, scope_id: String(record.scope_ref), expected_version: Number(nativeScope!.version), policy, roe_artifact_ref: input.artifactRef, roe_artifact_version: input.artifactVersion, idempotency_key: `scope:${actor.engagementId}:${input.requestId}`, principal: actor.id });
  const scope: EbScopeRevision = { ...input.revision, scopeRevision: result.revision.id, digest: String(result.revision.policy_digest), validFrom: policy.valid_from, validUntil: policy.valid_until };
  await tx.sql.run("INSERT INTO eb_scope_revisions(scope_revision,engagement_id,body) VALUES(?,?,?)", scope.scopeRevision, actor.engagementId, JSON.stringify(scope));
  metadata.currentScopeRevision = scope.scopeRevision; metadata.currentPlanRevision = null;
  return { scope };
 });
}
export async function queryPlan(tx: EbTransaction, engagementId: string, ref?: string): Promise<TestPlanRevision> {
 const engagement = await productEngagement(transactionStore(tx), tx.sql, engagementId);
 const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_test_plans WHERE engagement_id=? AND plan_revision=?", engagementId, ref ?? engagement.currentPlanRevision);
 if (!row) throw new DomainError("validation_error", "计划修订不存在");
 return JSON.parse(row.body) as TestPlanRevision;
}
export async function commitPlan(tx: EbTransaction, actor: EbPrincipal, input: CommitTestPlanInput, config?: EzBuddyConfiguration) {
 return productWrite(tx, actor, "eb.plan.commit", input, async (_record, metadata) => {
  const scope = await queryScope(tx, actor.engagementId);
  const items = await queryTestItems(tx, actor.engagementId);
  const deadline = Date.parse(input.revision.budgets.deadlineAt);
  if (deadline <= Date.parse(await tx.sql.now()) || deadline > Date.parse(scope.validUntil!)) throw new DomainError("validation_error", "计划期限超出范围有效期");
  // 缺省批准与每个角色键控批准都必须与部署批准清单逐字段一致（B3-6 异构档位），并按角色持久化各自费率。
  const approvedEntryFor = (approval: ProviderApproval) => {
    const approved = config?.approvedProviders?.find((provider) => provider.approvalRef === approval.approvalRef);
    if (!approved || approved.modelDigest !== approval.modelDigest || approved.endpointDigest !== approval.endpointDigest || approved.rateVersion !== approval.rateVersion || approved.currency !== approval.currency || approved.contextLimit !== approval.contextLimit || approved.maxOutputTokens !== approval.maxOutputTokens || approved.thinking !== approval.thinking || input.revision.budgets.currency !== approved.currency || !Number.isSafeInteger(approved.rates.inputMicrosPerMillion) || !Number.isSafeInteger(approved.rates.outputMicrosPerMillion) || approved.rates.inputMicrosPerMillion < 0 || approved.rates.outputMicrosPerMillion < 0) throw new DomainError("authorization_error", "计划模型或费率不在可信部署批准清单中");
    if (Object.values(approved.rates).length !== 4 || Object.values(approved.rates).some(rate => !Number.isSafeInteger(rate) || rate < 0)) throw new DomainError("authorization_error", "批准价格必须是非负安全整数");
    return approved;
  };
  const approvedEntries = [input.revision.providerApproval, ...Object.values(input.revision.providerApprovals ?? {})].map(approvedEntryFor);
  // §7.2 异构模型档位：档位键控批准同样逐字段对照部署批准清单；档位的摘要与费率版本必须与其批准一致，输出/输入上限不得超过批准
  const modelProfiles = input.revision.modelProfiles ?? [];
  if (new Set(modelProfiles.map(profile => profile.profileId)).size !== modelProfiles.length) throw new DomainError("validation_error", "模型档位 profileId 重复");
  const profileApprovals = Object.entries(input.revision.providerApprovalsByProfile ?? {}).map(([profileId, approval]) => {
    if (!modelProfiles.some(profile => profile.profileId === profileId)) throw new DomainError("validation_error", "档位批准引用了未声明的模型档位");
    return [profileId, approvedEntryFor(approval)] as const;
  });
  const profileApproved: Record<string, (typeof profileApprovals)[number][1]> = Object.fromEntries(profileApprovals);
  for (const profile of modelProfiles) {
    const bound = profileApproved[profile.profileId] ?? approvedEntryFor(input.revision.providerApproval);
    if (profile.modelDigest !== bound.modelDigest || profile.rateVersion !== bound.rateVersion) throw new DomainError("authorization_error", "模型档位的模型摘要或费率版本与批准不符");
    if (profile.maxInputTokens > bound.contextLimit || profile.maxOutputTokens > bound.maxOutputTokens) throw new DomainError("validation_error", "模型档位的输入或输出上限超过批准值");
  }
  const approved = approvedEntries[0]!;
  if (input.revision.priorities.some(p => !input.revision.testItemIds.includes(p.testItemId))) throw new DomainError("validation_error", "优先级引用了计划外测试项");
  const assetVersions: Record<string, number> = {}, testItemVersions: Record<string, number> = {};
  for (const id of scope.assetIds) assetVersions[id] = Number((await transactionStore(tx).get(id))!.version);
  for (const id of input.revision.testItemIds) {
    const item = items.find(i => i.testItemId === id);
    if (!item || item.applicableAssetIds.some(a => !scope.assetIds.includes(a)) || !scope.allowedActionCategories.includes(item.actionCategory) || scope.forbiddenActions.includes(item.actionCategory)) throw new DomainError("validation_error", "计划测试项不存在或不满足当前范围");
    testItemVersions[id] = (await tx.sql.get<{ version: number }>("SELECT version FROM eb_test_items WHERE test_item_id=?", id))!.version;
  }
  // 费率只能来自部署批准清单：丢弃输入携带的 providerRates / providerRatesByRole，按角色批准逐个写入已批准费率。
  const keyedRoles = Object.keys(input.revision.providerApprovals ?? {});
  const { providerRates: _inputRates, providerRatesByRole: _inputRatesByRole, providerRatesByProfile: _inputRatesByProfile, ...revision } = input.revision as CommitTestPlanInput["revision"] & Partial<Pick<TestPlanRevision, "providerRates" | "providerRatesByRole" | "providerRatesByProfile">>;
  const providerRatesByRole = Object.fromEntries(approvedEntries.slice(1).map((entry, index) => [keyedRoles[index]!, { ...entry.rates }]));
  const providerRatesByProfile = Object.fromEntries(profileApprovals.map(([profileId, entry]) => [profileId, { ...entry.rates }]));
  const plan = { ...revision, ...(profileApprovals.length ? { providerRatesByProfile } : {}), providerRates: { ...approved.rates }, providerRatesByRole, planRevision: uuidv7(), scopeRevision: scope.scopeRevision, assetVersions, testItemVersions };
  await tx.sql.run("INSERT INTO eb_test_plans(plan_revision,engagement_id,body) VALUES(?,?,?)", plan.planRevision, actor.engagementId, JSON.stringify(plan));
  metadata.currentPlanRevision = plan.planRevision;
  return { plan };
 });
}

export async function queryScopeProjection(tx: EbTransaction, engagementId: string, ref?: string): Promise<import("@taric/schemas").ScopePolicyProjection> {
 const scope = await queryScope(tx, engagementId, ref);
 const native = (await transactionStore(tx).get(scope.scopeRevision))!;
 const policy = native.policy as unknown as ReturnType<typeof normalizeScopePolicy>;
 return {
   scopeRevision: scope.scopeRevision, validFrom: policy.valid_from, validUntil: policy.valid_until,
   allowedHosts: policy.allowed_targets, excludedTargets: scope.excludedTargets, allowedAssetIds: scope.assetIds,
   allowedProtocols: scope.allowedProtocols, allowedPorts: scope.allowedPorts, allowedActions: scope.allowedActionCategories,
   forbiddenActions: scope.forbiddenActions, credentialUseRule: scope.credentialUseRule, sourceRefs: scope.sourceRefs,
   transportPolicy: scope.transportPolicy,
   ...(scope.executionPolicy !== undefined ? { executionPolicy: scope.executionPolicy } : {}),
   ...(scope.commandPolicy !== undefined ? { commandPolicy: scope.commandPolicy } : {}),
   policyDigest: scope.digest,
 };
}
