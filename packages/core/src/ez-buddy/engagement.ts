import type { CreateEngagementInput, EngagementMetadata, EngagementRecord, EngagementSlot } from "@taric/schemas";
import type { AuthorityStore, CanonicalRecord } from "../store.js";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { digest } from "./digest.js";

export async function engagementSlot(sql: AuthoritySqlDriver): Promise<EngagementSlot> {
  const row = await sql.get<{ active_engagement_id: string | null; revision: number }>("SELECT * FROM eb_active_engagement WHERE singleton=1");
  return { activeEngagementId: row?.active_engagement_id ?? null, slotRevision: row?.revision ?? 0 };
}
export async function acquireEngagementSlot(sql: AuthoritySqlDriver, engagementId: string, expectedSlotRevision: number): Promise<void> {
  await sql.run("INSERT INTO eb_active_engagement(singleton,active_engagement_id,revision) VALUES(1,NULL,0) ON CONFLICT(singleton) DO NOTHING");
  const slot = await engagementSlot(sql);
  if (slot.activeEngagementId) throw new DomainError("active_engagement_exists", "已有活动项目");
  const changed = await sql.run("UPDATE eb_active_engagement SET active_engagement_id=?,revision=revision+1 WHERE singleton=1 AND revision=? AND active_engagement_id IS NULL", engagementId, expectedSlotRevision);
  if (changed.changes !== 1) throw new DomainError("stale_version", "全局活动槽位修订已过期");
}
export async function assertWorkbenchActive(sql: AuthoritySqlDriver, engagement: Record<string, unknown>): Promise<void> {
  const metadata = engagement.eb_workbench as EngagementMetadata | undefined;
  if (metadata && (!metadata.currentScopeRevision || !metadata.currentPlanRevision || (await engagementSlot(sql)).activeEngagementId !== engagement.id)) throw new DomainError("conflict", "工作台项目未占用活动槽位");
}
export async function productEngagement(store: AuthorityStore, sql: AuthoritySqlDriver, id: string): Promise<EngagementRecord> {
  const record = await store.get(id);
  if (!record || record.kind !== "engagement" || !record.eb_workbench) throw new DomainError("validation_error", "工作台项目不存在");
  return { ...(record.eb_workbench as unknown as EngagementMetadata), engagementId: id, name: String(record.name), active: (await engagementSlot(sql)).activeEngagementId === id };
}
export async function updateEngagement(store: AuthorityStore, record: CanonicalRecord, metadata: EngagementMetadata, operation: string, actor: string): Promise<void> {
  await store.commit({ ...record, eb_workbench: metadata }, "L2", undefined, { operation, principal: actor, engagement_id: record.engagement_id }, true, Number(record.version));
}
export async function createEngagement(store: AuthorityStore, sql: AuthoritySqlDriver, actor: string, input: CreateEngagementInput): Promise<EngagementRecord> {
  const previous = await sql.get<{ operation: string; principal: string; request_hash: string; result: string }>("SELECT * FROM eb_bootstrap_requests WHERE request_id=?", input.requestId);
  if (previous) {
    if (previous.operation !== "eb.engagement.create" || previous.principal !== actor || previous.request_hash !== digest(input)) throw new DomainError("idempotency_conflict", "全局请求号已经绑定其他身份或输入");
    return JSON.parse(previous.result) as EngagementRecord;
  }
  if (input.expectedRevision !== 0) throw new DomainError("stale_version", "新项目的预期修订必须为零");
  const start = Date.parse(input.testWindow.startsAt), end = Date.parse(input.testWindow.endsAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || end <= Date.parse(await sql.now())) throw new DomainError("validation_error", "测试时间窗必须有限且尚未结束");
  const record = await store.initializeEngagement({ name: input.name, scope: { allowed_targets: [], excluded_targets: [], rules_of_engagement_ref: "未批准范围" } });
  const metadata: EngagementMetadata = { clientProjectId: input.clientProjectId, status: "draft", testWindow: input.testWindow, currentScopeRevision: null, currentPlanRevision: null, authorizationMaterialRefs: input.authorizationMaterialRefs, roeRefs: input.roeRefs, authorizationStatus: input.authorizationMaterialRefs.length ? "recorded" : "unknown", revision: 1 };
  await updateEngagement(store, record, metadata, "eb.engagement.create", actor);
  const output = await productEngagement(store, sql, record.id);
  await sql.run("INSERT INTO eb_bootstrap_requests(request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?)", input.requestId, "eb.engagement.create", actor, digest(input), JSON.stringify(output));
  return output;
}

export async function productWrite<T>(tx: import("./transaction.js").EbTransaction, actor: import("@taric/schemas").EbPrincipal, operation: string, input: { requestId: string; expectedRevision: number }, body: (record: CanonicalRecord, metadata: EngagementMetadata) => Promise<T>): Promise<T & { revision: number }> {
  const { transactionStore } = await import("./transaction.js");
  const store = transactionStore(tx);
  const previous = await tx.sql.get<{ operation: string; principal: string; request_hash: string; result: string }>("SELECT * FROM eb_authority_requests WHERE engagement_id=? AND request_id=?", actor.engagementId, input.requestId);
  if (previous) {
    if (previous.operation !== operation || previous.principal !== `${actor.role}:${actor.id}` || previous.request_hash !== digest(input)) throw new DomainError("idempotency_conflict", "产品请求号绑定其他操作、身份或内容");
    return JSON.parse(previous.result) as T & { revision: number };
  }
  const record = await store.get(actor.engagementId);
  if (!record?.eb_workbench || record.status === "archived") throw new DomainError("conflict", "工作台项目不存在或已经归档");
  const metadata = structuredClone(record.eb_workbench) as unknown as EngagementMetadata;
  if (metadata.revision !== input.expectedRevision) throw new DomainError("stale_version", "产品项目修订已过期");
  const value = await body(record, metadata);
  metadata.revision++;
  await updateEngagement(store, record, metadata, operation, actor.id);
  const output = { ...value, revision: metadata.revision };
  await tx.sql.run("INSERT INTO eb_authority_requests(engagement_id,request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?,?)", actor.engagementId, input.requestId, operation, `${actor.role}:${actor.id}`, digest(input), JSON.stringify(output));
  return output;
}

export async function activateEngagement(store: AuthorityStore, sql: AuthoritySqlDriver, actor: string, input: { engagementId: string; requestId: string; expectedRevision: number; expectedSlotRevision: number }): Promise<EngagementRecord> {
 const previous = await sql.get<{ operation: string; principal: string; request_hash: string; result: string }>("SELECT * FROM eb_bootstrap_requests WHERE request_id=?", input.requestId);
 if (previous) {
  if (previous.operation !== "eb.engagement.activate" || previous.principal !== actor || previous.request_hash !== digest(input)) throw new DomainError("idempotency_conflict", "激活请求号已绑定其他内容");
  return JSON.parse(previous.result) as EngagementRecord;
 }
 const product = await productEngagement(store, sql, input.engagementId);
 if (product.revision !== input.expectedRevision) throw new DomainError("stale_version", "项目激活修订已过期");
 if (product.status === "archived" || !product.currentScopeRevision || !product.currentPlanRevision) throw new DomainError("conflict", "项目缺少有效范围或计划");
 const scope = await store.get(product.currentScopeRevision);
 const nativeScope = scope ? await store.get(String(scope.scope_ref)) : undefined;
 const now = Date.parse(await sql.now());
 const policy = scope?.policy as { valid_from: string; valid_until: string } | undefined;
 const projection = await sql.get<{ manifest_ref: string }>("SELECT manifest_ref FROM eb_coverage_projections WHERE engagement_id=? AND scope_revision=? AND plan_revision=?", input.engagementId, product.currentScopeRevision, product.currentPlanRevision);
 if (!scope || nativeScope?.current_revision_ref !== scope.id || nativeScope.revision_state !== "approved" || !policy || now < Date.parse(policy.valid_from) || now >= Date.parse(policy.valid_until) || !projection) throw new DomainError("conflict", "项目范围失效或缺少真实覆盖投影");
 const manifest = await store.get(projection.manifest_ref);
 const snapshot = await store.coverageSnapshotPage({ engagement_id: input.engagementId, manifest_ref: projection.manifest_ref, manifest_digest: String(manifest!.manifest_digest), scope_revision_ref: scope.id, policy_digest: String(scope.policy_digest), include_candidates: true, visibility_mode: "complete", page_size: 200 });
 if (!snapshot.manifest_binding_verified || snapshot.missing_items.length || !snapshot.cells.length || !snapshot.complete_domain) throw new DomainError("conflict", "覆盖投影缺少真实完整单元");
 await acquireEngagementSlot(sql, input.engagementId, input.expectedSlotRevision);
 const record = (await store.get(input.engagementId))!;
 const metadata = structuredClone(record.eb_workbench) as unknown as EngagementMetadata;
 metadata.revision++; metadata.status = "ready";
 await updateEngagement(store, record, metadata, "eb.engagement.activate", actor);
 const result = await productEngagement(store, sql, input.engagementId);
 await sql.run("INSERT INTO eb_bootstrap_requests(request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?)", input.requestId, "eb.engagement.activate", actor, digest(input), JSON.stringify(result));
 return result;
}
