import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority, prepareEbReport } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";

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
    const jobInput = { ...scope, baseRevision: 0, assignmentRevision: 1, eventFrom: 1, eventThrough: 1, sourceRefs: [{ ref: workbench.artifact.content_ref, hash: artifactHash(workbench.bytes), watermark: workbench.artifact.version, visibility: "shared", assignmentId: null }] };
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
    const secondJobInput = { ...jobInput, baseRevision: 1, eventFrom: 2, eventThrough: 2 };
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

async function boardExecution(fixture, workbench, input, sourceRefs, kind = "board") {
  const authorization = await workbench.call("eb.processing.authorize", {
    requestId: uuidv7(), roles: [kind === "review" ? "reviewer" : "board"], sourceRefs,
    expiresAt: workbench.plan.plan.budgets.deadlineAt, budget: workbench.budget,
    policyDigest: digest({ policy: "看板绑定" }), approvalRef: "测试批准模型",
  });
  const job = await fixture.dispatch("eb.job.enqueue", workbench.host, {
    engagementId: workbench.engagementId, requestId: uuidv7(), kind, input, inputDigest: digest(input),
    processingAuthorizationRef: authorization.processingAuthorizationRef, budget: workbench.budget,
  });
  return fixture.dispatch("eb.job.claim", workbench.host, { engagementId: workbench.engagementId, jobId: job.jobId });
}

async function boardFacts(fixture, scope) {
  return {
    board: await fixture.driver.get("SELECT * FROM eb_boards WHERE engagement_id=? AND scope_id=?", scope.engagementId, scope.scopeId),
    versions: await fixture.driver.all("SELECT * FROM eb_board_versions"),
    operations: await fixture.driver.all("SELECT * FROM eb_board_operations"),
    jobs: await fixture.driver.all("SELECT job_id,status,result_ref,active_run_ref FROM eb_jobs"),
    results: await fixture.driver.all("SELECT * FROM eb_job_results"),
  };
}

for (const [name, frozen, kind] of [
  ["非看板任务", {}, "review"],
  ["项目", { engagementId: "其他项目" }],
  ["范围", { scopeId: "其他看板" }],
  ["分派", { assignmentId: "其他分派" }],
  ["代际", { executionGeneration: 999 }],
  ["基准修订", { baseRevision: 9 }],
  ["分派修订", { assignmentRevision: 9 }],
  ["事件起点", { eventFrom: 2, eventThrough: 2 }],
  ["事件终点", { eventThrough: 2 }],
] as const) {
  test(`看板 NO_CHANGE 拒绝冻结${name}不符并保持原子状态`, async () => {
    await withEbAuthority(async (fixture) => {
      const workbench = await preparePlannerWorkbench(fixture);
      const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
      const scope = { engagementId: workbench.engagementId, scopeId: "冻结看板", assignmentId: null, executionGeneration: control.executionGeneration };
      await fixture.dispatch("eb.board.open", workbench.host, scope);
      const fixed = { ...scope, baseRevision: 0, assignmentRevision: 1, eventFrom: 1, eventThrough: 1, sourceRefs: [] };
      const execution = await boardExecution(fixture, workbench, { ...fixed, ...frozen }, [], kind);
      const before = await boardFacts(fixture, scope);
      await expect(fixture.dispatch("eb.board.patch", workbench.host, {
        ...scope, baseRevision: fixed.baseRevision, assignmentRevision: fixed.assignmentRevision, eventFrom: fixed.eventFrom, eventThrough: fixed.eventThrough, requestId: uuidv7(), inputDigest: digest(execution.input), fence: execution.fence,
        proposal: { mode: "NO_CHANGE", changes: [] },
      })).rejects.toMatchObject({ code: "authorization_error" });
      expect(await boardFacts(fixture, scope)).toEqual(before);
    });
  });
}

for (const scenario of ["其他分派", "共享看板私有条目", "冻结缺来源", "批准缺来源", "冻结哈希", "冻结水位", "冻结可见性", "冻结分派", "目录水位", "伪造当前分派", "伪造共享来源", "批准哈希", "合法私有", "合法共享"] as const) {
  test(`看板实际消费来源边界：${scenario}`, async () => {
    await withEbAuthority(async (fixture) => {
      const workbench = await preparePlannerWorkbench(fixture, 2, 2);
      const first = await createPlannerAssignment(fixture, workbench, 0);
      const second = await createPlannerAssignment(fixture, workbench, 1);
      const report = await prepareEbReport({ ...fixture, engagementId: workbench.engagementId, host: workbench.host }, { assignment: ["其他分派", "伪造当前分派"].includes(scenario) ? second : first });
      const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
      const scope = { engagementId: workbench.engagementId, scopeId: "私有看板", assignmentId: scenario === "共享看板私有条目" ? null : first.assignmentId, executionGeneration: control.executionGeneration };
      await fixture.dispatch("eb.board.open", workbench.host, scope);
      const source = scenario === "合法共享"
        ? { ref: workbench.artifact.content_ref, hash: artifactHash(workbench.bytes), watermark: workbench.artifact.version, visibility: "shared", assignmentId: null }
        : { ref: report.artifact.content_ref, hash: artifactHash(report.bytes), watermark: report.artifact.version + (scenario === "目录水位" ? 1 : 0), visibility: scenario === "伪造共享来源" ? "shared" : "assignment_private", assignmentId: scenario === "伪造共享来源" ? null : scenario === "其他分派" ? second.assignmentId : first.assignmentId };
      const frozenSource = { ...source,
        ...(scenario === "冻结哈希" ? { hash: `sha256:${"0".repeat(64)}` } : {}),
        ...(scenario === "冻结水位" ? { watermark: source.watermark + 1 } : {}),
        ...(scenario === "冻结可见性" ? { visibility: "shared", assignmentId: null } : {}),
        ...(scenario === "冻结分派" ? { assignmentId: second.assignmentId } : {}),
      };
      const fixed = { ...scope, baseRevision: 0, assignmentRevision: first.revision, eventFrom: 1, eventThrough: 1 };
      const execution = await boardExecution(fixture, workbench, { ...fixed, sourceRefs: scenario === "冻结缺来源" ? [] : [frozenSource] }, scenario === "批准缺来源" ? [] : [source.ref]);
      if (scenario === "批准哈希") await fixture.driver.run("UPDATE eb_processing_authorizations SET source_hashes=? WHERE authorization_ref=(SELECT authorization_ref FROM eb_processing_bindings WHERE job_id=?)", JSON.stringify({ [source.ref]: `sha256:${"0".repeat(64)}` }), execution.jobId);
      const before = await boardFacts(fixture, scope);
      const patch = { ...fixed, requestId: uuidv7(), inputDigest: digest(execution.input), fence: execution.fence,
        proposal: { mode: "PATCH", changes: [{ op: "add", reason: "校验真实来源", item: {
          id: "条目", kind: "idea", text: "本地合成事实", assetRefs: [], condition: "已核对", confidence: "uncertain", supersedes: [],
          visibility: scenario === "伪造共享来源" ? "shared" : "assignment_private", assignmentId: scenario === "伪造共享来源" ? null : scenario === "其他分派" ? second.assignmentId : first.assignmentId, sourceRefs: [source],
        } }] } };
      if (scenario.startsWith("合法")) {
        await expect(fixture.dispatch("eb.board.patch", workbench.host, patch)).resolves.toMatchObject({ revision: 1, processedWatermark: 1 });
        const nextFixed = { ...fixed, baseRevision: 1, eventFrom: 2, eventThrough: 2 };
        const nextExecution = await boardExecution(fixture, workbench, { ...nextFixed, sourceRefs: [] }, []);
        const nextPatch = { ...nextFixed, requestId: uuidv7(), inputDigest: digest(nextExecution.input), fence: nextExecution.fence, proposal: { mode: "NO_CHANGE", changes: [] } };
        await expect(fixture.dispatch("eb.board.patch", workbench.host, nextPatch)).resolves.toMatchObject({ revision: 2, items: [{ id: "条目" }] });
        const retireFixed = { ...fixed, baseRevision: 2, eventFrom: 3, eventThrough: 3 };
        const retireExecution = await boardExecution(fixture, workbench, { ...retireFixed, sourceRefs: [source] }, []);
        const beforeRetire = await boardFacts(fixture, scope);
        await expect(fixture.dispatch("eb.board.patch", workbench.host, { ...retireFixed, requestId: uuidv7(), inputDigest: digest(retireExecution.input), fence: retireExecution.fence,
          proposal: { mode: "PATCH", changes: [{ op: "retire", itemId: "条目", sourceRefs: [source], reason: "未经批准不能消费退役依据" }] },
        })).rejects.toMatchObject({ code: "source_acl_denied" });
        expect(await boardFacts(fixture, scope)).toEqual(beforeRetire);
      } else {
        await expect(fixture.dispatch("eb.board.patch", workbench.host, patch)).rejects.toMatchObject({ code: "source_acl_denied" });
        expect(await boardFacts(fixture, scope)).toEqual(before);
      }
    });
  });
}
