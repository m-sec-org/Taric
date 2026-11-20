import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench } from "./helpers/planner.js";

const artifactHash = (value: string | Buffer) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

test("看板开放、CAS 提交与来源 ACL 使用真实 Authority", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const scope = {
      engagementId: workbench.engagementId,
      scopeId: "全局策略看板",
      assignmentId: null,
      executionGeneration: control.executionGeneration,
    };
    const opened = await fixture.dispatch("eb.board.open", workbench.host, scope);
    expect(opened).toMatchObject({ ...scope, revision: 0, processedWatermark: 0, items: [], freshness: "current", gapRefs: [] });

    const authorization = await workbench.call("eb.processing.authorize", {
      requestId: uuidv7(), roles: ["board"], sourceRefs: [workbench.artifact.content_ref],
      expiresAt: workbench.plan.plan.budgets.deadlineAt, budget: workbench.budget,
      policyDigest: digest({ policy: "看板观察" }), approvalRef: "测试批准模型",
    });
    const jobInput = { ...scope, baseRevision: 0, sourceRefs: [workbench.artifact.content_ref] };
    const job = await fixture.dispatch("eb.job.enqueue", workbench.host, {
      engagementId: workbench.engagementId, requestId: uuidv7(), kind: "board", input: jobInput, inputDigest: digest(jobInput),
      processingAuthorizationRef: authorization.processingAuthorizationRef, budget: workbench.budget,
    });
    const execution = await fixture.dispatch("eb.job.claim", workbench.host, { engagementId: workbench.engagementId, jobId: job.jobId });
    const patch = {
      ...scope,
      requestId: "看板请求:一",
      baseRevision: 0,
      assignmentRevision: 1,
      eventFrom: 1,
      eventThrough: 1,
      inputDigest: digest(execution.input),
      fence: execution.fence,
      proposal: { mode: "NO_CHANGE", changes: [] },
    };
    const saved = await fixture.dispatch("eb.board.patch", workbench.host, patch);
    expect(saved).toMatchObject({ ...scope, revision: 1, processedWatermark: 1, freshness: "current" });
    await expect(fixture.dispatch("eb.board.patch", workbench.host, patch)).resolves.toEqual(saved);
    await expect(fixture.dispatch("eb.board.patch", workbench.host, { ...patch, requestId: "看板请求:二" })).rejects.toMatchObject({ code: "board_cas_conflict" });
    await expect(fixture.dispatch("eb.board.get", workbench.host, scope)).resolves.toMatchObject({ revision: 1, processedWatermark: 1 });

    const source = {
      ref: workbench.artifact.content_ref,
      hash: artifactHash(workbench.bytes),
      watermark: workbench.artifact.version,
      visibility: "assignment_private",
      assignmentId: "其他分工",
    };
    const item = {
      id: "越权线索", kind: "idea", text: "尝试共享私有来源", assetRefs: [], condition: "永远为真",
      confidence: "uncertain", sourceRefs: [source], supersedes: [],
      visibility: "shared", assignmentId: null,
    };
    const secondJobInput = { ...scope, baseRevision: 1, sourceRefs: [workbench.artifact.content_ref] };
    const secondJob = await fixture.dispatch("eb.job.enqueue", workbench.host, {
      engagementId: workbench.engagementId, requestId: uuidv7(), kind: "board", input: secondJobInput, inputDigest: digest(secondJobInput),
      processingAuthorizationRef: authorization.processingAuthorizationRef, budget: workbench.budget,
    });
    const secondExecution = await fixture.dispatch("eb.job.claim", workbench.host, { engagementId: workbench.engagementId, jobId: secondJob.jobId });
    await expect(fixture.dispatch("eb.board.patch", workbench.host, {
      ...patch,
      requestId: "看板请求:越权",
      baseRevision: 1,
      eventFrom: 2,
      eventThrough: 2,
      inputDigest: digest(secondExecution.input),
      fence: secondExecution.fence,
      proposal: { mode: "PATCH", changes: [{ op: "add", item, reason: "尝试越权" }] },
    })).rejects.toMatchObject({ code: "source_acl_denied" });
    await expect(fixture.dispatch("eb.board.get", workbench.host, scope)).resolves.toMatchObject({ revision: 1 });
  });
});

test("项目暂停后看板开放和提交失败关闭", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const scope = { engagementId: workbench.engagementId, scopeId: "暂停看板", assignmentId: null, executionGeneration: control.executionGeneration };
    await fixture.dispatch("eb.board.open", workbench.host, scope);
    const product = await workbench.query();
    await workbench.call("eb.engagement.pause", {
      version: "eb.engagement.pause/1", engagementId: workbench.engagementId, requestId: uuidv7(),
      expectedRevision: product.revision, expectedControlRevision: control.revision,
      managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation,
      ownerHost: control.ownerHost, reason: "验证看板暂停门",
    });
    await expect(fixture.dispatch("eb.board.get", workbench.host, scope)).resolves.toMatchObject({ revision: 0 });
    await expect(fixture.dispatch("eb.board.open", workbench.host, { ...scope, scopeId: "暂停后新看板" })).rejects.toMatchObject({ code: "conflict" });
  });
});
