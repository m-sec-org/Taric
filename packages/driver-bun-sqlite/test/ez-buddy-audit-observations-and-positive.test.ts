import { expect, test } from "bun:test";
import {
  evaluateCoverageGate,
  hasCalibratedPositiveEvidence,
  LEAD_RETESTABLE_STATUSES,
  resolveLeadRetestableStatuses,
  uuidv7,
  type CoverageCell,
} from "@taric/core";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecision, completeModelAuditWatermark } from "./helpers/planner-decision.js";
import { closeCoverageGaps } from "./helpers/coverage-closure.js";
import { ackEbEffect, claimEbStop } from "../../core/test/helpers/ez-buddy.mjs";

test("eb_audit_observations 持久化、租户触发器、dispose 与封板屏障完整闭环", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready", { beforeTick: closeCoverageGaps });
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const plannerStop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, plannerStop.target, plannerStop.claim);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });

    // 未绑定租户直插触发器 fail-closed
    await expect(
      f.driver.run(
        "INSERT INTO eb_audit_observations(engagement_id,tenant_id,observation_id,assignment_id,scope_revision,kind,severity,source_refs,watermark,status,disposition_ref,summary,model_profile_ref,execution_generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        uuidv7(), "local-single-tenant", "obs-bad", null, "scope-1", "evidence_gap", "high", "[]", 0, "open", null, "缺租户绑定", null, 1, "2026-12-27T00:00:00.000Z", "2026-12-27T00:00:00.000Z",
      ),
    ).rejects.toThrow(/tenant_binding_missing/);

    // 伪造超越当前最终领域事件水位的 watermark 必须 fail-closed 拒绝
    await expect(f.dispatch("eb.audit.observation.record", p.host, {
      engagementId: p.engagementId,
      requestId: "req:gap-future-wm",
      observationId: "obs:future-wm",
      assignmentId: null,
      scopeRevision: request.decision.scopeRevision,
      kind: "evidence_gap",
      severity: "high",
      sourceRefs: [p.artifact.content_ref],
      watermark: 1,
      summary: "伪造未来水位",
      executionGeneration: control.executionGeneration,
      createdAt: "2026-12-27T00:00:00.000Z",
    })).rejects.toMatchObject({ code: "validation_error" });

    // 先写入真实可审计业务领域事件（domain: "lead"，sequence=1），使后续 watermark=1 合法
    const seedLeadId = uuidv7();
    await f.dispatch("eb.lead.intake", p.host, {
      engagementId: p.engagementId,
      requestId: "req:lead-seed-1",
      executionGeneration: control.executionGeneration,
      leadId: seedLeadId,
      kind: "anomaly",
      priority: 50,
      assetId: p.assets.assets[0].assetId,
      statement: "种子线索推进可审计业务事件水位至 1",
      evidenceRefs: [{ ref: p.artifact.content_ref, hash: p.artifact.content_hash, watermark: p.artifact.version, visibility: "shared", assignmentId: null }],
      limitations: ["仅用于审计水位闭环测试"],
      recoveryEntry: "回读工件",
      originAssignmentId: null,
      originRunId: null,
      originObservationId: null,
      originCandidateId: null,
    });
    await f.dispatch("eb.lead.dispose", p.actor, {
      engagementId: p.engagementId,
      requestId: "req:lead-seed-1-dismiss",
      leadId: seedLeadId,
      expectedRevision: 1,
      action: "dismiss",
      reason: "测试水位推进后处置",
      derivedAssignmentId: null,
      derivedFindingId: null,
      reviewCaseId: null,
      supersededByLeadId: null,
    });

    // 主机写入 open 过程缺口 + 非阻塞 stalled
    const gapId = "obs:gap-1";
    const recordedGap = await f.dispatch("eb.audit.observation.record", p.host, {
      engagementId: p.engagementId,
      requestId: "req:gap-1",
      observationId: gapId,
      assignmentId: null,
      scopeRevision: request.decision.scopeRevision,
      kind: "evidence_gap",
      severity: "high",
      sourceRefs: [p.artifact.content_ref],
      watermark: 1,
      summary: "缺少跨身份对照样本",
      modelProfileRef: "observer-strict",
      executionGeneration: control.executionGeneration,
      createdAt: "2026-12-27T00:00:00.000Z",
    });
    expect(recordedGap.duplicate).toBe(false);
    expect(recordedGap.observation).toMatchObject({ observationId: gapId, status: "open", tenantId: "local-single-tenant" });

    // 幂等重放
    const dupGap = await f.dispatch("eb.audit.observation.record", p.host, {
      engagementId: p.engagementId,
      requestId: "req:gap-1",
      observationId: gapId,
      assignmentId: null,
      scopeRevision: request.decision.scopeRevision,
      kind: "evidence_gap",
      severity: "high",
      sourceRefs: [p.artifact.content_ref],
      watermark: 1,
      summary: "缺少跨身份对照样本",
      modelProfileRef: "observer-strict",
      executionGeneration: control.executionGeneration,
      createdAt: "2026-12-27T00:00:00.000Z",
    });
    expect(dupGap.duplicate).toBe(true);

    // 写入非阻塞 stalled
    await f.dispatch("eb.audit.observation.record", p.host, {
      engagementId: p.engagementId,
      requestId: "req:stalled-1",
      observationId: "obs:stalled-1",
      assignmentId: null,
      scopeRevision: request.decision.scopeRevision,
      kind: "stalled",
      severity: "low",
      sourceRefs: [p.artifact.content_ref],
      watermark: 1,
      summary: "非阻塞提示",
      executionGeneration: control.executionGeneration,
      createdAt: "2026-12-27T00:00:00.000Z",
    });

    // 非操作员处置被拒绝
    await expect(f.dispatch("eb.audit.observation.dispose", p.host, {
      engagementId: p.engagementId,
      requestId: "req:dispose-bad",
      observationId: gapId,
      status: "accepted",
      dispositionRef: "waiver-1",
    })).rejects.toMatchObject({ code: "authorization_error" });

    // preflight 与 seal 均被 open 过程缺口阻塞
    const preflight1 = await f.dispatch("eb.finalization.preflight", p.host, {
      engagementId: p.engagementId,
      expectedRevision: control.revision,
      executionGeneration: control.executionGeneration,
    });
    expect(preflight1.blockers).toContain(`audit_gap_open:${gapId}`);
    await expect(f.dispatch("eb.finalization.seal", p.host, {
      requestId: "seal:blocked",
      expectedRevision: control.revision,
      engagementId: p.engagementId,
      executionGeneration: control.executionGeneration,
      scopeRevision: request.decision.scopeRevision,
      taskManifestRevision: request.decision.planRevision,
      candidateIntakeWatermark: preflight1.candidateIntakeWatermark,
      dispositionWatermark: preflight1.dispositionWatermark,
      residualManifestDigest: preflight1.residualManifestDigest,
      plannerDecisionRef: receipt.decisionId,
    })).rejects.toMatchObject({ code: "residual_incomplete" });

    // 操作员处置并推进权威审计水位后解除阻塞，stalled 仍为 open 不阻塞 seal
    const disposed = await f.dispatch("eb.audit.observation.dispose", p.actor, {
      engagementId: p.engagementId,
      requestId: "req:dispose-1",
      observationId: gapId,
      status: "disposed",
      dispositionRef: "disp:gap-1",
    });
    expect(disposed.observation.status).toBe("disposed");

    await completeModelAuditWatermark(f, p);

    const preflight2 = await f.dispatch("eb.finalization.preflight", p.host, {
      engagementId: p.engagementId,
      expectedRevision: control.revision,
      executionGeneration: control.executionGeneration,
    });
    expect(preflight2.blockers).toEqual([]);

    // 新增第二个可审计业务领域事件（lead）后，即便确定性 observer:% 看板拥有高水位，也不得掩盖滞后的模型审计水位
    const seedLeadId2 = uuidv7();
    await f.dispatch("eb.lead.intake", p.host, {
      engagementId: p.engagementId,
      requestId: "req:lead-seed-2",
      executionGeneration: control.executionGeneration,
      leadId: seedLeadId2,
      kind: "anomaly",
      priority: 40,
      assetId: p.assets.assets[0].assetId,
      statement: "第二个业务事件推进可审计水位",
      evidenceRefs: [{ ref: p.artifact.content_ref, hash: p.artifact.content_hash, watermark: p.artifact.version, visibility: "shared", assignmentId: null }],
      limitations: ["仅用于审计水位滞后测试"],
      recoveryEntry: "回读工件",
      originAssignmentId: null,
      originRunId: null,
      originObservationId: null,
      originCandidateId: null,
    });
    await f.dispatch("eb.lead.dispose", p.actor, {
      engagementId: p.engagementId,
      requestId: "req:lead-seed-2-dismiss",
      leadId: seedLeadId2,
      expectedRevision: 1,
      action: "dismiss",
      reason: "排除未消化线索以独立验证水位滞后",
      derivedAssignmentId: null,
      derivedFindingId: null,
      reviewCaseId: null,
      supersededByLeadId: null,
    });
    await f.driver.run(
      "INSERT INTO eb_boards(engagement_id,tenant_id,scope_id,assignment_id,execution_generation,revision,processed_watermark,items,freshness,gap_refs,tokenizer_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      p.engagementId,
      "local-single-tenant",
      "observer:deterministic-high",
      null,
      control.executionGeneration,
      1,
      99,
      "[]",
      "current",
      "[]",
      `sha256:${"c".repeat(64)}`,
    );
    const preflight3 = await f.dispatch("eb.finalization.preflight", p.host, {
      engagementId: p.engagementId,
      expectedRevision: control.revision,
      executionGeneration: control.executionGeneration,
    });
    expect(preflight3.blockers).toContain("observer_watermark_lag");
  });
});

test("positive 校准判定、unverified_positive 门禁与 resolveLeadRetestableStatuses", () => {
  expect(LEAD_RETESTABLE_STATUSES).not.toContain("positive");
  expect(resolveLeadRetestableStatuses()).not.toContain("positive");
  expect(resolveLeadRetestableStatuses({ leadRetestPolicy: { allowPositiveLeadRetest: true } })).toContain("positive");
  const snapshot = { evidence: [{ ref: "ev:1", declaredHash: null, hash: `sha256:${"a".repeat(64)}`, catalog: {}, trust: "untrusted" as const }] };
  expect(hasCalibratedPositiveEvidence([{ itemId: "criterion:1", verdict: "verified" }], snapshot)).toBe(false);
  expect(hasCalibratedPositiveEvidence([{ itemId: "criterion:1", verdict: "verified", positiveFinding: true, evidenceRefs: [] }], snapshot)).toBe(false);
  expect(hasCalibratedPositiveEvidence([{ itemId: "criterion:1", verdict: "verified", positiveFinding: true, evidenceRefs: ["ev:forged"] }], snapshot)).toBe(false);
  expect(hasCalibratedPositiveEvidence([{ itemId: "criterion:1", verdict: "verified", positiveFinding: true, evidenceRefs: ["ev:1"] }], snapshot)).toBe(true);

  const cell: CoverageCell = {
    id: uuidv7(), engagement_id: uuidv7(), kind: "coverage", version: 1, trust_level: "L1",
    created_at: "2026-12-27T00:00:00.000Z", updated_at: "2026-12-27T00:00:00.000Z",
    resource_ref: uuidv7(), test_category: "sqli", conditions: [], status: "positive", limitations: [], evidence_refs: [],
  };
  expect(evaluateCoverageGate([cell]).gaps.some(g => g.kind === "unverified_positive")).toBe(true);
});
