import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildScopeArtifact, createPrincipal, digest, uuidv7 } from "../../core/dist/index.js";
import { uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import { PLANNER_SYSTEM, prepareDecision, prepareDecisionFor } from "./helpers/planner-decision.js";

async function prepareRunningSolver(f: any, p: any, cellIndex = 0) {
  const assignment = await createPlannerAssignment(f, p, cellIndex);
  const execution = await f.dispatch("eb.job.claim", p.host, {
    engagementId: p.engagementId,
    jobId: assignment.jobId,
  });
  const sessionId = `worker-${execution.fence.attemptId}`;
  await f.dispatch("artifact.session.bind", p.host, {
    engagement_id: p.engagementId,
    session_id: sessionId,
    root: f.engagementSessionRoot(p.engagementId, sessionId),
    mode: "run-bound",
    work_run_id: execution.fence.runId,
    attempt_id: execution.fence.attemptId,
    generation: execution.fence.generation,
    owner_host: p.host.id,
  });
  const reportBytes = Buffer.from("运行窗口内 Solver 报告", "utf8");
  const reportArtifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, sessionId, reportBytes, p.host);
  return { assignment, execution, sessionId, reportBytes, reportArtifact };
}

async function submitSolverReport(
  f: any,
  p: any,
  solver: Awaited<ReturnType<typeof prepareRunningSolver>>,
  submissionKind: "incremental" | "final",
) {
  const content = {
    engagementId: p.engagementId,
    requestId: `report:${submissionKind}:${solver.execution.fence.runId}`,
    expectedRevision: solver.assignment.revision,
    assignmentId: solver.assignment.assignmentId,
    fence: solver.execution.fence,
    reportId: uuidv7(),
    submissionKind,
    reportBytesBase64: solver.reportBytes.toString("base64"),
    checklistResults: [],
    evidenceRefs: [],
    historyWatermark: { sessionId: solver.sessionId, branchId: "main" as const, throughSequence: 0 },
  };
  const { reportBytesBase64: _bytes, ...fields } = content;
  return f.dispatch("eb.report.accept", p.host, {
    ...fields,
    reportArtifactRef: solver.reportArtifact.content_ref,
    payloadHash: digest(content),
  });
}

async function advanceScopeRevision(f: any, p: any) {
  const current = await p.query();
  const input = { ...p.request, requestId: uuidv7(), expectedRevision: current.revision };
  const artifact = await uploadEbArtifact(
    { ...f, engagementId: p.engagementId },
    "范围约束正文",
    buildScopeArtifact(current, p.assets.assets, input, p.actor.id),
    p.host,
  );
  return p.call("eb.scope.commit", {
    ...input,
    artifactRef: artifact.content_ref,
    artifactVersion: artifact.version,
  });
}

async function advancePlanRevision(f: any, p: any) {
  const current = await p.query();
  const { planRevision: _planRevision, scopeRevision: _scopeRevision, assetVersions: _assetVersions, testItemVersions: _testItemVersions, providerRates: _providerRates, ...revision } = p.plan.plan;
  return p.call("eb.plan.commit", {
    requestId: uuidv7(),
    expectedRevision: current.revision,
    revision,
  });
}

for (const kind of ["hold", "dispatch"] as const) {
  test(`Planner 运行窗口内 Solver 执行增量 eb.report.accept 后，control.revision 不递增且提交 ${kind} 成功（0 CAS 冲突）`, async () => {
    await withEbAuthority(async (f: any) => {
      const p = await preparePlannerWorkbench(f, 2, 2, { promptDigest: digest(PLANNER_SYSTEM) });
      p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
      const solver = await prepareRunningSolver(f, p, 0);
      const { request } = await prepareDecisionFor(f, p, kind, {
        targets: (workbench: any) => [{ assetId: workbench.projected.bindings[1].assetId, testItemIds: [workbench.projected.bindings[1].testItemId] }],
      });

      const controlBefore = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
      const accepted = await submitSolverReport(f, p, solver, "incremental");
      expect(accepted).toMatchObject({ status: "REPORT_ACCEPTED", reportRevision: 1, phase: "executing" });

      const controlAfter = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
      expect(controlAfter.revision).toBe(controlBefore.revision);
      expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_reports WHERE assignment_id=?", solver.assignment.assignmentId)).toEqual({ count: 1 });
      expect((await f.dispatch("eb.assignment.query", p.host, { engagementId: p.engagementId, assignmentId: solver.assignment.assignmentId })).revision).toBe(solver.assignment.revision + 1);

      const receipt = await f.dispatch("eb.planner.commit", p.host, request);
      expect(receipt).toMatchObject({ kind, jobId: request.execution.jobId });
      expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: kind === "dispatch" ? 2 : 1 });
    });
  });
}

test("Planner 运行窗口内 Solver 执行 final eb.report.accept 后，hold 与 dispatch 放行兄弟正常停止过渡态而 pause_project 仍拒绝", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 2, { promptDigest: digest(PLANNER_SYSTEM) });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const solver = await prepareRunningSolver(f, p, 0);
    const { request } = await prepareDecisionFor(f, p, "hold");

    const controlBefore = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const accepted = await submitSolverReport(f, p, solver, "final");
    expect(accepted).toMatchObject({ status: "REPORT_ACCEPTED", reportRevision: 1 });
    expect(accepted.stopEffectId).toBeTruthy();

    const controlAfter = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    expect(controlAfter.revision).toBe(controlBefore.revision);

    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt).toMatchObject({ kind: "hold", jobId: request.execution.jobId, effect: { kind: "none" } });
  });

  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 2, { promptDigest: digest(PLANNER_SYSTEM) });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const solver = await prepareRunningSolver(f, p, 0);
    const { request } = await prepareDecisionFor(f, p, "dispatch", {
      targets: (workbench: any) => [{ assetId: workbench.projected.bindings[1].assetId, testItemIds: [workbench.projected.bindings[1].testItemId] }],
    });

    await submitSolverReport(f, p, solver, "final");
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt).toMatchObject({ kind: "dispatch", jobId: request.execution.jobId });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 2 });
  });

  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 2, { promptDigest: digest(PLANNER_SYSTEM) });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const solver = await prepareRunningSolver(f, p, 0);
    const { request } = await prepareDecisionFor(f, p, "pause_project");

    await submitSolverReport(f, p, solver, "final");
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("unresolved_execution_blocking"),
    });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_planner_decisions")).toEqual({ count: 0 });
  });
});

test("hold 允许非控制面推高 control.revision，但严格拒绝 semantic_mismatch、product_revision_conflict 与过期停止占用", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, request } = await prepareDecision(f, "hold");
    const controlBefore = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await f.driver.run("UPDATE eb_engagement_control SET revision=revision+1 WHERE engagement_id=?", p.engagementId);

    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt).toMatchObject({ kind: "hold", currentControlRevision: controlBefore.revision + 1 });
  });

  await withEbAuthority(async (f: any) => {
    const { p, request } = await prepareDecision(f, "hold");
    await f.driver.run("DELETE FROM eb_planner_semantics WHERE engagement_id=? AND job_id=?", p.engagementId, request.execution.jobId);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("semantic_mismatch"),
    });
  });

  await withEbAuthority(async (f: any) => {
    const { p, request } = await prepareDecision(f, "hold");
    const engagementRecord = await f.store.get(p.engagementId);
    const metadata = structuredClone(engagementRecord.eb_workbench);
    metadata.revision += 1;
    await f.store.commit(
      { ...engagementRecord, eb_workbench: metadata },
      "L2",
      undefined,
      { operation: "test.bump_product_revision", principal: p.actor.id, engagement_id: p.engagementId },
      true,
      Number(engagementRecord.version),
    );
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("product_revision_conflict"),
    });
  });

  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 2, { promptDigest: digest(PLANNER_SYSTEM) });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const solver = await prepareRunningSolver(f, p, 0);
    const { request } = await prepareDecisionFor(f, p, "hold");
    const accepted = await submitSolverReport(f, p, solver, "final");
    const expired = new Date(Date.parse(await f.driver.now()) - 1000).toISOString();
    await f.driver.run(
      "UPDATE eb_runtime_effects SET status='applying', claim_expires_at=? WHERE effect_id=?",
      expired,
      accepted.stopEffectId,
    );
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("unresolved_execution_blocking"),
    });
  });
});

for (const [change, expectedCode, expectedMessage] of [
  ["scope", "stale_version", "工作台当前计划不存在"],
  ["plan", "authorization_error", "Planner 策略与当前范围、计划或批准模型不一致"],
] as const) {
  for (const kind of ["dispatch", "hold"] as const) {
    test(`Planner 运行窗口内 ${change} 修订变更后，提交 ${kind} 被拒绝`, async () => {
      await withEbAuthority(async (f: any) => {
        const { p, request } = await prepareDecision(f, kind);
        if (change === "scope") await advanceScopeRevision(f, p);
        else await advancePlanRevision(f, p);

        await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
          code: expectedCode,
          message: expect.stringContaining(expectedMessage),
        });
        expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
        expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_planner_decisions")).toEqual({ count: 0 });
      });
    });
  }
}

async function bumpRecordVersion(f: any, p: any, recordId: string, trustLevel: "L1" | "L2", operation: string) {
  const record = await f.store.get(recordId);
  await f.store.commit(
    { ...record },
    trustLevel,
    undefined,
    { operation, principal: p.actor.id, engagement_id: p.engagementId },
    true,
    Number(record.version),
  );
}

for (const [label, mutate, expectedCode, expectedMessage] of [
  [
    "asset.version",
    async (f: any, p: any) => bumpRecordVersion(f, p, p.assets.assets[0].assetId, "L2", "test.bump_asset_version"),
    "stale_version",
    "冻结计划的原生资产版本已变化",
  ],
  [
    "testItem.version",
    async (f: any) => f.driver.exec("UPDATE eb_test_items SET version=version+1"),
    "stale_version",
    "冻结计划的测试项版本已变化",
  ],
  [
    "coverage cell version",
    async (f: any, p: any) => bumpRecordVersion(f, p, p.projected.bindings[0].cellId, "L1", "test.bump_coverage_version"),
    "conflict",
    "规划目标不属于当前可初次派发的单元或版本已变化",
  ],
] as const) {
  test(`dispatch 目标 ${label} 过期时必须拒绝（承重不变量 #7/#13 未降级）`, async () => {
    await withEbAuthority(async (f: any) => {
      const { p, request } = await prepareDecision(f, "dispatch");
      await mutate(f, p);
      await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
        code: expectedCode,
        message: expect.stringContaining(expectedMessage),
      });
      expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
    });
  });
}

for (const kind of ["pause_project", "seal_ready"] as const) {
  test(`${kind} 仍要求严格 control.revision 一致`, async () => {
    await withEbAuthority(async (f: any) => {
      const { p, request } = await prepareDecision(f, kind);
      await f.driver.run("UPDATE eb_engagement_control SET revision=revision+1 WHERE engagement_id=?", p.engagementId);
      await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("control_revision_conflict"),
      });
      expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_planner_decisions")).toEqual({ count: 0 });
      if (kind === "dispatch") {
        expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
      }
      if (kind === "pause_project") {
        expect((await p.query()).status).toBe("running");
      }
    });
  });
}
