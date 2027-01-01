import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { appendDomainEvent, registerTransportPrincipal, uuidv7 } from "../../core/dist/index.js";
import { uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench } from "./helpers/planner.js";

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

async function leadFixture(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const p = await preparePlannerWorkbench(f);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: "事件证据", root: f.engagementSessionRoot(p.engagementId, "事件证据"), mode: "host-session" });
  const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, "事件证据", "事件证据原文", p.host, { history_content_class: "execution_history", category: "tool-output" });
  const source = { ref: artifact.content_ref, hash: sha("事件证据原文"), watermark: artifact.version, visibility: "shared" as const, assignmentId: null };
  const intake = (leadId: string) => ({
    engagementId: p.engagementId, requestId: uuidv7(), executionGeneration: control.executionGeneration, leadId, kind: "anomaly", priority: 5, assetId: p.assets.assets[0].assetId,
    statement: "回环目标一次异常差异", evidenceRefs: [source], limitations: ["单次异常，尚未复验"], recoveryEntry: "回读证据复验",
    originAssignmentId: null, originRunId: null, originObservationId: null, originCandidateId: null,
  });
  const dispose = (leadId: string, expectedRevision: number) => ({
    engagementId: p.engagementId, requestId: uuidv7(), leadId, expectedRevision, action: "defer", reason: "需要复验证据",
    derivedAssignmentId: null, derivedFindingId: null, reviewCaseId: null, supersededByLeadId: null,
  });
  return { p, intake, dispose };
}

test("intake/dispose 与事件同事务提交，分页形状与 P0-A DomainEvent 一致", async () => {
  await withEbAuthority(async f => {
    const { p, intake, dispose } = await leadFixture(f);
    const leadId = uuidv7();
    const request = intake(leadId);
    await f.dispatch("eb.lead.intake", p.host, request);
    const first = await f.dispatch("eb.domain-event.page", p.host, { engagementId: p.engagementId, afterSequence: 0 });
    expect(first.events.length).toBe(1);
    expect(Object.keys(first.events[0]).sort()).toEqual(["domain", "entityId", "idempotencyKey", "payload", "revision", "sequence", "tenantId"]);
    expect(first.events[0]).toMatchObject({ tenantId: "local-single-tenant", domain: "lead", entityId: leadId, revision: 1, sequence: 1, idempotencyKey: `${request.requestId}:lead-intake` });
    expect(first.nextAfterSequence).toBe(1);
    await f.dispatch("eb.lead.dispose", f.operator, dispose(leadId, 1));
    const second = await f.dispatch("eb.domain-event.page", p.host, { engagementId: p.engagementId, afterSequence: 1 });
    expect(second.events.length).toBe(1);
    expect(second.events[0]).toMatchObject({ tenantId: "local-single-tenant", domain: "lead", entityId: leadId, revision: 2, sequence: 2 });
  });
});

test("intake 幂等重试不重复产生事件", async () => {
  await withEbAuthority(async f => {
    const { p, intake } = await leadFixture(f);
    const request = intake(uuidv7());
    await f.dispatch("eb.lead.intake", p.host, request);
    expect(await f.dispatch("eb.lead.intake", p.host, request)).toMatchObject({ duplicate: true });
    const page = await f.dispatch("eb.domain-event.page", p.host, { engagementId: p.engagementId, afterSequence: 0 });
    expect(page.events.length).toBe(1);
  });
});

test("事务回滚后事件不可见；幂等键重复返回原序号", async () => {
  await withEbAuthority(async f => {
    const principal = { role: "host" as const, id: "主机一", engagementId: f.engagementId };
    await expect(f.driver.transaction("write", async () => {
      await appendDomainEvent({ sql: f.driver }, principal, { domain: "lead", entityId: uuidv7(), revision: 1, idempotencyKey: "回滚键", payload: {} });
      throw new Error("回滚");
    })).rejects.toThrow("回滚");
    const gone = await f.driver.get("SELECT 1 AS ok FROM eb_domain_events WHERE idempotency_key=?", "回滚键");
    expect(gone).toBeNull();
    const input = { domain: "lead", entityId: uuidv7(), revision: 1, idempotencyKey: "幂等键一", payload: {} };
    const first = await f.driver.transaction("write", () => appendDomainEvent({ sql: f.driver }, principal, input));
    const replay = await f.driver.transaction("write", () => appendDomainEvent({ sql: f.driver }, principal, input));
    expect(replay.sequence).toBe(first.sequence);
    const count = await f.driver.get<{ value: number }>("SELECT COUNT(*) AS value FROM eb_domain_events WHERE idempotency_key=?", "幂等键一");
    expect(Number(count?.value)).toBe(1);
  });
});

test("跨租户事件读取拒绝；企业租户事件携带显式 tenantId 且空 tenant_id 写入被 CHECK 拒绝", async () => {
  await withEbAuthority(async f => {
    const { p } = await leadFixture(f);
    const intruder = registerTransportPrincipal({ ...p.host, tenant_id: "tenant-b" });
    await expect(f.dispatch("eb.domain-event.page", intruder, { engagementId: p.engagementId, afterSequence: 0 })).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });

    // 企业租户事件写入并读回，验证 tenantId 显式返回且空 tenant_id 受 CHECK 约束拦截
    const tenantOperator = registerTransportPrincipal({ ...f.operator, tenant_id: "tenant-a" });
    const created = await f.dispatch("engagement.init", tenantOperator, { tenant_id: "tenant-a", scope: { allowed_targets: ["https://example.invalid"], excluded_targets: [], rules_of_engagement_ref: "roe:租户甲事件" } });
    const tenantHost = registerTransportPrincipal({ ...p.host, engagement_id: created.id, tenant_id: "tenant-a" });
    await f.driver.transaction("write", () => appendDomainEvent({ sql: f.driver }, { role: "host", id: tenantHost.id, engagementId: created.id, tenantId: "tenant-a" }, { domain: "lead", entityId: uuidv7(), revision: 1, idempotencyKey: "企业事件键", payload: { ok: true } }));
    const enterprisePage = await f.dispatch("eb.domain-event.page", tenantHost, { engagementId: created.id, afterSequence: 0 });
    expect(enterprisePage.events).toHaveLength(1);
    expect(Object.keys(enterprisePage.events[0]).sort()).toEqual(["domain", "entityId", "idempotencyKey", "payload", "revision", "sequence", "tenantId"]);
    expect(enterprisePage.events[0].tenantId).toBe("tenant-a");

    await expect(f.driver.run(
      "INSERT INTO eb_domain_events(engagement_id,tenant_id,sequence,domain,entity_id,revision,idempotency_key,payload,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      created.id, "", 99, "lead", uuidv7(), 1, "空租户事件", "{}", new Date().toISOString(),
    )).rejects.toThrow();
  });
});

test("appendDomainEvent 幂等重放内容不一致拒绝，一致返回原序号（评审 M3）", async () => {
  await withEbAuthority(async f => {
    const { p } = await leadFixture(f);
    const principal = { id: p.host.id, role: p.host.role, engagementId: p.engagementId, tenantId: "local-single-tenant" };
    const append = (entityId: string) => f.store.withEzBuddyTransaction(principal, "eb.lead.intake", tx =>
      appendDomainEvent(tx, principal, { domain: "lead", entityId, revision: 1, idempotencyKey: "key-m3", payload: {} }));
    const first = await append("e-1");
    expect(first.sequence).toBe(1);
    await expect(append("e-2")).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect((await append("e-1")).sequence).toBe(1);
  });
});
