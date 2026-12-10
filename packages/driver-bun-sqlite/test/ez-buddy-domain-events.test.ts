import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { appendDomainEvent, uuidv7 } from "../../core/dist/index.js";
import { uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench } from "./helpers/planner.js";

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

async function leadFixture(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const p = await preparePlannerWorkbench(f);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: "事件证据", root: join(f.contentRoot, "事件证据"), mode: "host-session" });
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
    expect(Object.keys(first.events[0]).sort()).toEqual(["domain", "entityId", "idempotencyKey", "payload", "revision", "sequence"]);
    expect(first.events[0]).toMatchObject({ domain: "lead", entityId: leadId, revision: 1, sequence: 1, idempotencyKey: `${request.requestId}:lead-intake` });
    expect(first.nextAfterSequence).toBe(1);
    await f.dispatch("eb.lead.dispose", f.operator, dispose(leadId, 1));
    const second = await f.dispatch("eb.domain-event.page", p.host, { engagementId: p.engagementId, afterSequence: 1 });
    expect(second.events.length).toBe(1);
    expect(second.events[0]).toMatchObject({ domain: "lead", entityId: leadId, revision: 2, sequence: 2 });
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

test("跨租户事件读取拒绝", async () => {
  await withEbAuthority(async f => {
    const { p } = await leadFixture(f);
    const intruder = { ...p.host, tenant_id: "tenant-b" };
    await expect(f.dispatch("eb.domain-event.page", intruder, { engagementId: p.engagementId, afterSequence: 0 })).rejects.toMatchObject({ code: "authorization_error" });
  });
});
