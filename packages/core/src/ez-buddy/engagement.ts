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
  if (engagement.eb_workbench && (await engagementSlot(sql)).activeEngagementId !== engagement.id) throw new DomainError("conflict", "工作台项目未占用活动槽位");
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
