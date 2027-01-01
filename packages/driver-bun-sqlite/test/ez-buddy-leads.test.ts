import { expect, test } from "bun:test";
import { EZ_BUDDY_WORKBENCH_VERSION, operationContract } from "@taric/schemas";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecision, completeModelAuditWatermark } from "./helpers/planner-decision.js";
import { closeCoverageGaps } from "./helpers/coverage-closure.js";
import { preparePlannerWorkbench } from "./helpers/planner.js";

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

async function leadFixture(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const p = await preparePlannerWorkbench(f);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: "线索证据", root: f.engagementSessionRoot(p.engagementId, "线索证据"), mode: "host-session" });
  const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, "线索证据", "线索证据原文", p.host, { history_content_class: "execution_history", category: "tool-output" });
  const source = { ref: artifact.content_ref, hash: sha("线索证据原文"), watermark: artifact.version, visibility: "shared" as const, assignmentId: null };
  const assetId = p.assets.assets[0].assetId;
  const intake = (leadId: string, extra: Record<string, unknown> = {}) => ({
    engagementId: p.engagementId, requestId: uuidv7(), executionGeneration: control.executionGeneration, leadId, kind: "anomaly", priority: 5, assetId,
    statement: "回环目标一次异常差异", evidenceRefs: [source], limitations: ["单次异常，尚未复验"], recoveryEntry: "回读证据复验",
    originAssignmentId: null, originRunId: null, originObservationId: null, originCandidateId: null, ...extra,
  });
  const dispose = (leadId: string, expectedRevision: number, action: string, extra: Record<string, unknown> = {}) => ({
    engagementId: p.engagementId, requestId: uuidv7(), leadId, expectedRevision, action, reason: null,
    derivedAssignmentId: null, derivedFindingId: null, reviewCaseId: null, supersededByLeadId: null, ...extra,
  });
  return { p, control, source, assetId, intake, dispose };
}

test("线索域操作注册为严格 Authority 合同", () => {
  expect(operationContract("eb.lead.intake")).toMatchObject({ roles: ["host"], request: "ebLeadIntakeRequest", response: "ebLeadIntakeResult", idempotent: true, mutates_authority: true, extension_contract_version: EZ_BUDDY_WORKBENCH_VERSION });
  expect(operationContract("eb.lead.query")).toMatchObject({ roles: ["host", "operator"], mutates_authority: false });
  expect(operationContract("eb.lead.dispose")).toMatchObject({ roles: ["operator"], mutates_authority: true });
  expect(operationContract("eb.lead.retention")).toMatchObject({ roles: ["host", "operator"], mutates_authority: false });
  expect(operationContract("eb.review.observation.escalate")).toMatchObject({ roles: ["operator"], mutates_authority: true });
});

test("intake 幂等入账并写入真实血缘边与配对候选，保留保护集覆盖非终态证据", async () => {
  await withEbAuthority(async f => {
    const { p, intake, source } = await leadFixture(f);
    const leadId = uuidv7();
    const request = intake(leadId);
    const first = await f.dispatch("eb.lead.intake", p.host, request);
    expect(first).toMatchObject({ leadId, revision: 1, status: "undigested", candidateId: `lead:${leadId}`, duplicate: false });
    expect(await f.dispatch("eb.lead.intake", p.host, request)).toMatchObject({ leadId, duplicate: true });
    // 血缘：claim(id=leadId) + supported_by/derived_from 边指向真实同项目记录。
    const claim = await f.store.get(leadId);
    expect(claim).toMatchObject({ kind: "claim", status: "proposed" });
    const relations = await f.driver.all("SELECT body FROM records WHERE engagement_id=? AND kind='relation'", p.engagementId);
    const edges = relations.map((row: { body: string }) => JSON.parse(row.body) as { from_ref: string; predicate: string; to_ref: string });
    const supported = edges.filter(edge => edge.from_ref === leadId && edge.predicate === "supported_by");
    const derived = edges.filter(edge => edge.from_ref === leadId && edge.predicate === "derived_from");
    expect(supported.length).toBe(1);
    expect(derived.length).toBe(1);
    for (const edge of [...supported, ...derived]) {
      const target = await f.store.get(edge.to_ref);
      expect(target?.engagement_id).toBe(p.engagementId);
    }
    // 配对候选进入屏障；保留保护集包含该证据。
    const barrier = await f.dispatch("eb.candidate.barrier", p.host, { engagementId: p.engagementId, executionGeneration: 0, expectedIntakeWatermark: 1 });
    expect(barrier).toMatchObject({ leadCount: 1, unresolvedLeadCount: 1, unresolvedLeadIds: [leadId], deferredLeadCount: 0 });
    const retention = await f.dispatch("eb.lead.retention", p.host, { engagementId: p.engagementId });
    expect(retention.leadCount).toBe(1);
    expect(retention.protectedEvidenceRefs).toEqual([{ ...source, leadIds: [leadId] }]);
  });
});

test("intake 拒绝缺失限制/恢复入口、坏哈希与不存在工件", async () => {
  await withEbAuthority(async f => {
    const { p, intake, source } = await leadFixture(f);
    for (const patch of [
      { limitations: [] },
      { recoveryEntry: "  " },
      { evidenceRefs: [{ ...source, ref: "不存在@v1" }] },
      { evidenceRefs: [{ ...source, hash: sha("篡改") }] },
      { evidenceRefs: [{ ...source, watermark: source.watermark + 1 }] },
    ]) {
      await expect(f.dispatch("eb.lead.intake", p.host, intake(uuidv7(), patch))).rejects.toMatchObject({ code: expect.any(String) });
    }
  });
});

test("线索状态机与 CAS：dismiss/defer 强制理由，verify 必须绑定已审引用，reopen 重新阻断", async () => {
  await withEbAuthority(async f => {
    const { p, intake, dispose } = await leadFixture(f);
    const leadId = uuidv7();
    await f.dispatch("eb.lead.intake", p.host, intake(leadId));
    // dismiss 无理由拒绝。
    await expect(f.dispatch("eb.lead.dispose", p.actor, dispose(leadId, 1, "dismiss"))).rejects.toMatchObject({ code: "validation_error" });
    // verify 无已审引用拒绝；伪造发现拒绝。
    await expect(f.dispatch("eb.lead.dispose", p.actor, dispose(leadId, 1, "verify"))).rejects.toMatchObject({ code: "validation_error" });
    await expect(f.dispatch("eb.lead.dispose", p.actor, dispose(leadId, 1, "verify", { derivedFindingId: uuidv7() }))).rejects.toMatchObject({ code: "validation_error" });
    // 非法转换：undigested 不能 reopen。
    await expect(f.dispatch("eb.lead.dispose", p.actor, dispose(leadId, 1, "reopen"))).rejects.toMatchObject({ code: "conflict" });
    // CAS：错误 expectedRevision。
    await expect(f.dispatch("eb.lead.dispose", p.actor, dispose(leadId, 9, "dismiss", { reason: "复核排除" }))).rejects.toMatchObject({ code: "stale_version" });
    // defer 成功后 reopen 回到 undigested 并重新入账配对候选。
    const deferred = await f.dispatch("eb.lead.dispose", p.actor, dispose(leadId, 1, "defer", { reason: "等待环境复验" }));
    expect(deferred).toMatchObject({ revision: 2, status: "deferred" });
    const barrierDeferred = await f.dispatch("eb.candidate.barrier", p.host, { engagementId: p.engagementId, executionGeneration: 0, expectedIntakeWatermark: 1 });
    expect(barrierDeferred).toMatchObject({ unresolvedLeadCount: 0, deferredLeadCount: 1 });
    const reopened = await f.dispatch("eb.lead.dispose", p.actor, dispose(leadId, 2, "reopen", { reason: "环境就绪重新消化" }));
    expect(reopened).toMatchObject({ revision: 3, status: "undigested", candidateId: `lead:${leadId}:r3` });
    const barrierReopen = await f.dispatch("eb.candidate.barrier", p.host, { engagementId: p.engagementId, executionGeneration: 0, expectedIntakeWatermark: 2 });
    expect(barrierReopen).toMatchObject({ unresolvedLeadCount: 1, unresolvedLeadIds: [leadId] });
    // dismiss 终态后不可再 dispose（除 reopen）。
    const dismissed = await f.dispatch("eb.lead.dispose", p.actor, dispose(leadId, 3, "dismiss", { reason: "复验确认为缓存抖动" }));
    expect(dismissed).toMatchObject({ revision: 4, status: "dismissed" });
    await expect(f.dispatch("eb.lead.dispose", p.actor, dispose(leadId, 4, "verify", { reviewCaseId: uuidv7() }))).rejects.toMatchObject({ code: "conflict" });
    // 修订审计链完整不可变。
    const revisions = await f.driver.all("SELECT revision,status,actor_role FROM eb_lead_revisions WHERE engagement_id=? AND lead_id=? ORDER BY revision", p.engagementId, leadId);
    expect(revisions.map((row: { revision: number; status: string }) => [row.revision, row.status])).toEqual([[1, "undigested"], [2, "deferred"], [3, "undigested"], [4, "dismissed"]]);
  });
});

test("固定 readSeq 签名游标分页：状态变化不重排后续页", async () => {
  await withEbAuthority(async f => {
    const { p, intake, dispose } = await leadFixture(f);
    const ids = [uuidv7(), uuidv7(), uuidv7()];
    for (const [index, leadId] of ids.entries()) await f.dispatch("eb.lead.intake", p.host, intake(leadId, { priority: 9 - index }));
    const first = await f.dispatch("eb.lead.query", p.actor, { engagementId: p.engagementId, limit: 1 });
    expect(first.count).toBe(3);
    expect(first.items[0].leadId).toBe(ids[0]);
    expect(typeof first.nextCursor).toBe("string");
    // 在分页途中处置首条线索，后续页仍按固定 readSeq 返回原投影。
    await f.dispatch("eb.lead.dispose", p.actor, dispose(ids[0], 1, "dismiss", { reason: "分页途中排除" }));
    const second = await f.dispatch("eb.lead.query", p.actor, { engagementId: p.engagementId, limit: 1, cursor: first.nextCursor });
    expect(second.readSeq).toBe(first.readSeq);
    expect(second.items[0].leadId).toBe(ids[1]);
    expect(second.items[0].status).toBe("undigested");
    // 过滤条件变化使游标失效。
    await expect(f.dispatch("eb.lead.query", p.actor, { engagementId: p.engagementId, limit: 1, cursor: first.nextCursor, status: "dismissed" })).rejects.toMatchObject({ code: "invalid_cursor" });
    // 当前读已反映处置。
    const current = await f.dispatch("eb.lead.query", p.actor, { engagementId: p.engagementId, status: "dismissed", limit: 10 });
    expect(current.items.map((item: { leadId: string }) => item.leadId)).toEqual([ids[0]]);
  });
});

test("undigested 线索阻断封板预检，dismiss 后通过", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready", { beforeTick: closeCoverageGaps });
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const plannerStop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, plannerStop.target, plannerStop.claim);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: "封板线索证据", root: f.engagementSessionRoot(p.engagementId, "封板线索证据"), mode: "host-session" });
    const artifact = await uploadEbArtifact(local, "封板线索证据", "封板线索证据原文", p.host, { history_content_class: "execution_history", category: "tool-output" });
    const leadId = uuidv7();
    await f.dispatch("eb.lead.intake", p.host, {
      engagementId: p.engagementId, requestId: uuidv7(), executionGeneration: control.executionGeneration, leadId, kind: "anomaly", priority: 5,
      assetId: p.assets.assets[0].assetId, statement: "封板前遗留异常", evidenceRefs: [{ ref: artifact.content_ref, hash: sha("封板线索证据原文"), watermark: artifact.version, visibility: "shared", assignmentId: null }],
      limitations: ["尚未复验"], recoveryEntry: "回读证据复验", originAssignmentId: null, originRunId: null, originObservationId: null, originCandidateId: null,
    });
    const preflightRequest = { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration };
    const blocked = await f.dispatch("eb.finalization.preflight", p.host, preflightRequest);
    expect(blocked.blockers).toContain("candidate_incomplete");
    await f.dispatch("eb.lead.dispose", p.actor, { engagementId: p.engagementId, requestId: uuidv7(), leadId, expectedRevision: 1, action: "dismiss", reason: "复验排除", derivedAssignmentId: null, derivedFindingId: null, reviewCaseId: null, supersededByLeadId: null });
    await completeModelAuditWatermark(f, p);
    const cleared = await f.dispatch("eb.finalization.preflight", p.host, preflightRequest);
    expect(cleared.blockers).toEqual([]);
    expect(receipt.decisionId).toBeTruthy();
  });
});

test("操作员升级 open 人工观察为 operator_escalated 线索，冻结快照不变且幂等", async () => {
  await withEbAuthority(async f => {
    const { p, assetId } = await leadFixture(f);
    // 构造一个已冻结审核案例与 open 人工观察（missing 来源）。
    const assignment = await f.dispatch("eb.assignment.create", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: (await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).revision, taskManifest: { title: "升级分派", objective: "验证升级", acceptanceCriteria: ["保留证据"], coverageManifestRef: p.projected.manifestRef, coverageCellRefs: [p.projected.bindings[0].cellId], credentialRefs: [], sourceRefs: [] }, scopeRevision: p.scope.scope.scopeRevision, deadlineAt: p.plan.plan.budgets.deadlineAt, budget: p.budget, processingAuthorizationRef: p.solver.processingAuthorizationRef });
    const reviewCaseId = uuidv7();
    const snapshotHash = sha("升级快照");
    await f.driver.run("INSERT INTO eb_review_cases(review_case_id,engagement_id,assignment_id,report_id,report_revision,assembly_id,phase,snapshot_revision,snapshot_hash,snapshot_body) VALUES(?,?,?,?,?,?,?,?,?,?)",
      reviewCaseId, p.engagementId, assignment.assignmentId, uuidv7(), 1, uuidv7(), "awaiting_audit", 1, snapshotHash, null);
    const observationId = uuidv7();
    await f.driver.run("INSERT INTO eb_review_observation_revisions(engagement_id,review_case_id,observation_id,revision,report_revision,commit_seq,status,observation,reason,submitted_by,submitted_at,source_body,escalated_lead_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)",
      p.engagementId, reviewCaseId, observationId, 1, 1, 1, "open", "响应头缺口：自定义响应头未采集", null, p.actor.id, "2026-11-20T00:00:00.000Z", JSON.stringify({ kind: "missing", reason: "not_captured" }));
    const leadId = uuidv7();
    const escalate = { engagementId: p.engagementId, requestId: uuidv7(), reviewCaseId, observationId, expectedRevision: 1, leadId, assetId, priority: 7, limitations: ["响应头未采集"], recoveryEntry: "复核采集配置后重采" };
    const result = await f.dispatch("eb.review.observation.escalate", p.actor, escalate);
    expect(result).toMatchObject({ leadId, revision: 1, status: "undigested", observationId, observationRevision: 2, reviewCaseId, duplicate: false });
    expect(await f.dispatch("eb.review.observation.escalate", p.actor, escalate)).toMatchObject({ leadId, duplicate: true });
    const lead = await f.store.get(leadId);
    expect(lead).toMatchObject({ kind: "claim" });
    const row = await f.driver.get("SELECT status,escalated_lead_id,observation FROM eb_review_observation_revisions WHERE engagement_id=? AND observation_id=? ORDER BY revision DESC LIMIT 1", p.engagementId, observationId);
    expect(row).toMatchObject({ status: "open", escalated_lead_id: leadId });
    const leads = await f.dispatch("eb.lead.query", p.actor, { engagementId: p.engagementId, status: "undigested", limit: 10 });
    expect(leads.items.find((item: { leadId: string }) => item.leadId === leadId)).toMatchObject({ kind: "operator_escalated", originObservationId: observationId });
    // host 不能升级。
    await expect(f.dispatch("eb.review.observation.escalate", p.host, { ...escalate, requestId: uuidv7(), leadId: uuidv7() })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("ebLeadDisposeRequest TS 合同与 wire schema 一致：不含只读输出字段", async () => {
  const { validateContract } = await import("../../core/dist/index.js");
  const { coreSchema } = await import("@taric/schemas");
  // 类型级：合法 wire 请求必须能在 EbLeadDisposeRequest 下通过 typecheck（无输出-only 必填字段）。
  const request: import("@taric/schemas").EbLeadDisposeRequest = {
    engagementId: uuidv7(), requestId: uuidv7(), leadId: uuidv7(), expectedRevision: 1, action: "dismiss",
    reason: "复核后确认异常来自本地缓存", derivedAssignmentId: null, derivedFindingId: null, reviewCaseId: null, supersededByLeadId: null,
  };
  expect(() => validateContract("ebLeadDisposeRequest", request)).not.toThrow();
  // wire schema 拒绝输出-only 字段（additionalProperties:false）。
  expect(() => validateContract("ebLeadDisposeRequest", { ...request, derivedAssignmentIds: [], derivationAttempts: 0 })).toThrow();
  const schema = (coreSchema as { $defs: Record<string, { properties: Record<string, unknown>; required: string[] }> }).$defs.ebLeadDisposeRequest!;
  expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(request).sort());
  expect([...schema.required].sort()).toEqual(Object.keys(request).sort());
});
