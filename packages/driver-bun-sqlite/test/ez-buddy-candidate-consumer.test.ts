import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";

test("候选独立消费者按revision领取、阶段化并原子处置", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const source = {
      ref: workbench.artifact.content_ref,
      hash: `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`,
      watermark: workbench.artifact.version,
      visibility: "shared",
      assignmentId: null,
    };
    const intake = await fixture.dispatch("eb.candidate.intake", workbench.host, {
      requestId: "候选消费请求", engagementId: workbench.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:消费", sourceRefs: [source], sourceWatermark: source.watermark,
      createdAt: "2026-11-20T00:00:00.000Z", expiresAt: "2099-11-20T00:00:00.000Z",
      consumerKind: "planner", policyRevision: "候选策略:消费",
    });
    expect(await fixture.dispatch("eb.candidate.get", workbench.host, { engagementId: workbench.engagementId, candidateId: "候选:消费" })).toMatchObject({
      candidateId: "候选:消费", intakeSequence: 1, revision: 1, trustState: "not_requested",
      scopeDisposition: { kind: "unresolved" }, consumerState: "pending", consumerJobId: null, canonicalRef: null,
    });

    const authorization = await workbench.call("eb.processing.authorize", workbench.authorizationInput);
    const input = { candidateId: "候选:消费", intakeSequence: intake.intakeSequence };
    const job = await fixture.dispatch("eb.job.enqueue", workbench.host, {
      engagementId: workbench.engagementId, requestId: uuidv7(), kind: "planner", input, inputDigest: digest(input),
      processingAuthorizationRef: authorization.processingAuthorizationRef, budget: workbench.budget,
    });
    const execution = await fixture.dispatch("eb.job.claim", workbench.host, { engagementId: workbench.engagementId, jobId: job.jobId });
    const claim = { engagementId: workbench.engagementId, candidateId: "候选:消费", expectedRevision: 1, execution, inputDigest: digest(input) };
    const running = await fixture.dispatch("eb.candidate.claim", workbench.host, claim);
    expect(running).toMatchObject({ revision: 2, trustState: "pending", consumerState: "running", consumerJobId: job.jobId, processingAuthorizationRef: authorization.processingAuthorizationRef });

    const staged = await fixture.dispatch("eb.candidate.stage", workbench.host, {
      ...claim, requestId: "候选阶段请求", expectedRevision: 2, proposalId: "提案:一", policyDigest: digest({ proposal: "一" }),
    });
    expect(staged).toMatchObject({ revision: 3, trustState: "reviewing", consumerState: "running" });
    await expect(fixture.dispatch("eb.candidate.stage", workbench.host, {
      ...claim, requestId: "候选阶段旧请求", expectedRevision: 2, proposalId: "提案:二", policyDigest: digest({ proposal: "二" }),
    })).rejects.toMatchObject({ code: "stale_version" });

    const assignment = await createPlannerAssignment(fixture, workbench);
    const resolved = await fixture.dispatch("eb.candidate.resolve", workbench.host, {
      ...claim, requestId: "候选处置请求", expectedRevision: 3, decision: "admit", proposalId: "提案:一",
      policyDigest: digest({ proposal: "一" }), evidenceSnapshotHash: digest({ evidence: source.ref }),
      expectedBaseVersion: assignment.revision, targetId: assignment.assignmentId, inputHash: digest(input),
      reviewRefs: [source.ref], reason: "候选对应真实分派",
    });
    expect(resolved).toMatchObject({
      revision: 4, trustState: "admitted", consumerState: "completed",
      scopeDisposition: { kind: "assigned", assignmentId: assignment.assignmentId, authorizationRef: "提案:一" },
    });
    await expect(fixture.dispatch("eb.candidate.barrier", workbench.host, {
      engagementId: workbench.engagementId, executionGeneration: control.executionGeneration, expectedIntakeWatermark: 1,
    })).resolves.toMatchObject({ dispositionWatermark: 1, unresolvedCount: 0, archiveGapCount: 0 });
  });
});

test("到期候选显式退役且晚到消费者不能复活", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const source = {
      ref: workbench.artifact.content_ref,
      hash: `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`,
      watermark: workbench.artifact.version,
      visibility: "shared",
      assignmentId: null,
    };
    const expiresAt = new Date(Date.parse(await fixture.driver.now()) + 60_000).toISOString();
    await fixture.dispatch("eb.candidate.intake", workbench.host, {
      requestId: "候选到期请求", engagementId: workbench.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:到期", sourceRefs: [source], sourceWatermark: source.watermark,
      createdAt: "2026-11-20T00:00:00.000Z", expiresAt, consumerKind: "planner", policyRevision: "候选策略:到期",
    });
    fixture.setClock(new Date(Date.parse(expiresAt) + 1).toISOString());
    const expired = await fixture.dispatch("eb.candidate.expire", workbench.host, {
      engagementId: workbench.engagementId, candidateId: "候选:到期", expectedRevision: 1, requestId: "候选退役请求",
    });
    expect(expired).toMatchObject({ revision: 2, trustState: "retired_expired", consumerState: "completed", retirementReason: "expires_at已到期" });
    await expect(fixture.dispatch("eb.candidate.expire", workbench.host, {
      engagementId: workbench.engagementId, candidateId: "候选:到期", expectedRevision: 1, requestId: "候选退役请求",
    })).resolves.toEqual(expired);
    await expect(fixture.dispatch("eb.candidate.get", workbench.host, { engagementId: workbench.engagementId, candidateId: "候选:到期" })).resolves.toMatchObject({ trustState: "retired_expired" });
    await expect(fixture.dispatch("eb.candidate.barrier", workbench.host, {
      engagementId: workbench.engagementId, executionGeneration: control.executionGeneration, expectedIntakeWatermark: 1,
    })).resolves.toMatchObject({ dispositionWatermark: 1, unresolvedCount: 0 });
  });
});

test("操作员可以显式处置候选范围且不伪造信任准入", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const source = {
      ref: workbench.artifact.content_ref,
      hash: `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`,
      watermark: workbench.artifact.version,
      visibility: "shared",
      assignmentId: null,
    };
    await fixture.dispatch("eb.candidate.intake", workbench.host, {
      requestId: "候选处置请求:范围", engagementId: workbench.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:范围", sourceRefs: [source], sourceWatermark: source.watermark,
      createdAt: "2026-11-20T00:00:00.000Z", expiresAt: "2099-11-20T00:00:00.000Z", consumerKind: "planner", policyRevision: "候选策略:范围",
    });
    const disposed = await fixture.dispatch("eb.candidate.dispose", workbench.actor, {
      engagementId: workbench.engagementId, candidateId: "候选:范围", expectedRevision: 1, requestId: "候选范围处置",
      disposition: { kind: "excluded", reason: "不在当前范围", authorizationRef: "操作员决定:一", limitationRef: "限制:一" },
    });
    expect(disposed).toMatchObject({ revision: 2, trustState: "not_requested", consumerState: "completed", scopeDisposition: { kind: "excluded" } });
    await expect(fixture.dispatch("eb.candidate.barrier", workbench.host, {
      engagementId: workbench.engagementId, executionGeneration: control.executionGeneration, expectedIntakeWatermark: 1,
    })).resolves.toMatchObject({ dispositionWatermark: 1, unresolvedCount: 0 });
  });
});
