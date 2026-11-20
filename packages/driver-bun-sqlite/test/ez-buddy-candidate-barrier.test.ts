import { expect, test } from "bun:test";
import { operationContract } from "@taric/schemas";
import { createHash } from "node:crypto";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench } from "./helpers/planner.js";

test("候选 intake 与固定屏障操作注册为严格 Authority 合同", () => {
  expect(operationContract("eb.candidate.intake")).toMatchObject({
    operation: "eb.candidate.intake",
    roles: ["host"],
    request: "ebCandidateIntakeRequest",
    response: "ebCandidateIntakeResult",
    idempotent: true,
    mutates_authority: true,
    engagement_scoped: true,
  });
  expect(operationContract("eb.candidate.manifest")).toMatchObject({
    operation: "eb.candidate.manifest",
    roles: ["host"],
    request: "ebCandidateManifestRequest",
    response: "ebCandidateManifestPage",
    idempotent: true,
    mutates_authority: false,
    engagement_scoped: true,
  });
  expect(operationContract("eb.candidate.barrier")).toMatchObject({
    operation: "eb.candidate.barrier",
    roles: ["host", "operator"],
    request: "ebCandidateBarrierRequest",
    response: "ebCandidateBarrierResult",
    idempotent: true,
    mutates_authority: false,
    engagement_scoped: true,
  });
});

test("正式候选 intake 幂等入账并保持完整清单与未决屏障", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
  const artifactHash = `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`;
    const source = {
      ref: workbench.artifact.content_ref,
    hash: artifactHash,
      watermark: workbench.artifact.version,
      visibility: "shared",
      assignmentId: null,
    };
    const request = {
      requestId: "候选请求:一",
      engagementId: workbench.engagementId,
      executionGeneration: control.executionGeneration,
      candidateId: "候选:一",
      sourceRefs: [source],
      sourceWatermark: workbench.artifact.version,
      createdAt: "2026-11-20T00:00:00.000Z",
      expiresAt: "2099-11-20T00:00:00.000Z",
      consumerKind: "planner",
      policyRevision: "候选策略:1",
    };

    const first = await fixture.dispatch("eb.candidate.intake", workbench.host, request);
    expect(first).toEqual({ candidateId: "候选:一", intakeSequence: 1, revision: 1, duplicate: false, queue: "execution" });
    await expect(fixture.dispatch("eb.candidate.intake", workbench.host, request)).resolves.toEqual({ ...first, duplicate: true });

    const page = await fixture.dispatch("eb.candidate.manifest", workbench.host, {
      engagementId: workbench.engagementId,
      executionGeneration: control.executionGeneration,
      throughIntakeSequence: 1,
      cursor: null,
      limit: 10,
    });
    expect(page).toMatchObject({ intakeWatermark: 1, count: 1, complete: true, nextCursor: null });
    expect(page.items[0]).toMatchObject({ candidateId: "候选:一", sourceRefs: [source], intakeSequence: 1, duplicate: false });

    await expect(fixture.dispatch("eb.candidate.barrier", workbench.host, {
      engagementId: workbench.engagementId,
      executionGeneration: control.executionGeneration,
      expectedIntakeWatermark: 1,
    })).resolves.toMatchObject({ count: 1, unresolvedCount: 1, unresolvedCandidateIds: ["候选:一"], dispositionWatermark: 0 });
  });
});

test("候选来源引用哈希或归属错误不能入账", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const artifactHash = `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`;
    const base = {
      requestId: "候选请求:坏来源",
      engagementId: workbench.engagementId,
      executionGeneration: control.executionGeneration,
      candidateId: "候选:坏来源",
      sourceWatermark: workbench.artifact.version,
      createdAt: "2026-11-20T00:00:00.000Z",
      expiresAt: "2099-11-20T00:00:00.000Z",
      consumerKind: "planner",
      policyRevision: "候选策略:1",
    };
    for (const patch of [
      { hash: `sha256:${"b".repeat(64)}` },
      { watermark: workbench.artifact.version + 1 },
      { visibility: "assignment_private", assignmentId: "不存在分工" },
    ]) {
      const request = { ...base, requestId: `${base.requestId}:${JSON.stringify(patch)}`, sourceRefs: [{ ref: workbench.artifact.content_ref, hash: artifactHash, watermark: workbench.artifact.version, visibility: "shared", assignmentId: null, ...patch }] };
      await expect(fixture.dispatch("eb.candidate.intake", workbench.host, request)).rejects.toMatchObject({ code: "authorization_error" });
    }
    await expect(fixture.dispatch("eb.candidate.barrier", workbench.host, {
      engagementId: workbench.engagementId,
      executionGeneration: control.executionGeneration,
      expectedIntakeWatermark: 0,
    })).resolves.toMatchObject({ count: 0 });
  });
});

test("Planner快照冻结看板版本与候选水位", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const scope = { engagementId: workbench.engagementId, scopeId: "全局策略看板", assignmentId: null, executionGeneration: control.executionGeneration };
    await fixture.dispatch("eb.board.open", workbench.host, scope);
    const artifactHash = `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`;
    await fixture.dispatch("eb.candidate.intake", workbench.host, {
      requestId: "候选请求:快照", engagementId: workbench.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:快照", sourceRefs: [{ ref: workbench.artifact.content_ref, hash: artifactHash, watermark: workbench.artifact.version, visibility: "shared", assignmentId: null }],
      sourceWatermark: workbench.artifact.version, createdAt: "2026-11-20T00:00:00.000Z", expiresAt: "2099-11-20T00:00:00.000Z",
      consumerKind: "planner", policyRevision: "候选策略:1",
    });
    const authorization = await workbench.call("eb.processing.authorize", workbench.authorizationInput);
    const page = await fixture.dispatch("eb.planner.snapshot", workbench.host, {
      engagementId: workbench.engagementId, mode: "create", requestId: "候选快照请求",
      processingAuthorizationRef: authorization.processingAuthorizationRef,
      policyDigest: workbench.authorizationInput.policyDigest, limit: 100,
    });
    expect(page.header.unsupported).toEqual(["observer"]);
    expect(page.header.totals.board).toBe(1);
    expect(page.header.totals.candidate).toBe(1);
    expect(page.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ domain: "board", id: scope.scopeId, value: expect.objectContaining({ revision: 0 }) }),
      expect.objectContaining({ domain: "candidate", id: "候选:快照", value: expect.objectContaining({ intakeSequence: 1, sourceRefs: [expect.objectContaining({ ref: workbench.artifact.content_ref })] }) }),
    ]));
  });
});

test("空候选域的零计数来自 Authority 且冷重开保持固定屏障", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const request = {
      engagementId: workbench.engagementId,
      executionGeneration: 0,
      expectedIntakeWatermark: 0,
    };
    const first = await fixture.dispatch("eb.candidate.barrier", workbench.host, request);
    expect(first).toMatchObject({
      intakeWatermark: 0,
      dispositionWatermark: 0,
      count: 0,
      unresolvedCount: 0,
      archiveGapCount: 0,
      unresolvedCandidateIds: [],
      archiveGapRefs: [],
    });
    expect(String(first.digest)).toMatch(/^sha256:[0-9a-f]{64}$/);

    await fixture.closeAndReopen();

    expect(await fixture.dispatch("eb.candidate.barrier", workbench.host, request)).toEqual(first);
  });
});
