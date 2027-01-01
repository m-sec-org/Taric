import { expect, test } from "bun:test";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM, completeModelAuditWatermark, prepareDecisionFor } from "./helpers/planner-decision.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";

type F = Parameters<Parameters<typeof withEbAuthority>[0]>[0];
type Workbench = Awaited<ReturnType<typeof preparePlannerWorkbench>>;
type Local = F & { engagementId: string; host: Workbench["host"] };

async function prepareWorkbench(f: F, assetCount = 2, concurrencyLimit = 1) {
  const p = await preparePlannerWorkbench(f, 1, concurrencyLimit, { promptDigest: digest(PLANNER_SYSTEM), assetCount });
  const local = { ...f, engagementId: p.engagementId, host: p.host } as Local;
  // 真实的处置策略摘要：当前范围修订的 policyDigest（eb.scope.query projection.policyDigest 同源）
  const policyDigest = String(p.scope.scope.digest);
  expect(policyDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
  return { p, local, policyDigest };
}

async function preflight(local: Local, p: Workbench) {
  const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  return local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration }) as Promise<{ residuals: Array<{ subjectId: string; subjectRevision: string; kind: "action" | "terminal"; dispositionStatus: string }>; blockers: string[]; residualManifestDigest: string; revision: number }>;
}

async function residualOf(local: Local, p: Workbench, subjectId: string) {
  const result = await local.dispatch("eb.residual.query", p.host, { engagementId: p.engagementId, subjectId });
  return result as { subjectId: string; subjectRevision: string; kind: "action" | "terminal"; dispositionStatus: string };
}

async function dispose(f: F, p: Workbench, residual: { subjectId: string; subjectRevision: string; kind: "action" | "terminal" }, overrides: Record<string, unknown> = {}) {
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  return f.dispatch("eb.residual.disposition", f.operator, {
    requestId: uuidv7(), expectedRevision: control.revision, engagementId: p.engagementId,
    subjectId: residual.subjectId, subjectRevision: residual.subjectRevision, kind: residual.kind,
    evidenceRefs: [], reason: "终态分派未产生报告，保留限制供最终化披露。", limitations: ["终态事实不代表新增测试结论。"],
    approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null, ...overrides,
  });
}

// 把分派推进到“无报告、无产物”的终态：阶段直接落库，关联任务取消且不再绑定活动执行（与 stop_work_group 取消后的权威状态一致）
async function markTerminal(f: F, assignment: { assignmentId: string; jobId: string }, phase: "cancelled" | "deadline_exceeded" | "manual_review") {
  await f.driver.run("UPDATE eb_assignments SET phase=? WHERE assignment_id=?", phase, assignment.assignmentId);
  await f.driver.run("UPDATE eb_jobs SET status='cancelled',hold_reason=NULL,active_run_ref=NULL WHERE job_id=?", assignment.jobId);
}

type SealIntent = { scopeRevision: string; taskManifestRevision: string; plannerDecisionRef: string };

// 提交一次 seal_ready 规划意图（每个夹具只能产生一次），之后可按不同的残余清单摘要多次尝试封板
async function commitSealReady(f: F, p: Workbench, local: Local): Promise<SealIntent> {
  const planner = await prepareDecisionFor(f, p, "seal_ready");
  const receipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
  const stop = await claimEbStop(local, { execution: planner.request.execution });
  await ackEbEffect(local, stop.target, stop.claim);
  return { scopeRevision: planner.request.decision.scopeRevision, taskManifestRevision: planner.request.decision.planRevision, plannerDecisionRef: receipt.decisionId };
}

async function seal(f: F, p: Workbench, local: Local, intent: SealIntent, residualManifestDigest: string) {
  await completeModelAuditWatermark(f, p);
  const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  return local.dispatch("eb.finalization.seal", p.host, {
    requestId: `封板请求:${uuidv7()}`, expectedRevision: control.revision, engagementId: p.engagementId, executionGeneration: control.executionGeneration,
    scopeRevision: intent.scopeRevision, taskManifestRevision: intent.taskManifestRevision,
    candidateIntakeWatermark: 0, dispositionWatermark: 0, residualManifestDigest, plannerDecisionRef: intent.plannerDecisionRef,
  });
}

test("残余处置拒绝伪造 approvedPolicyDigest 与跨对象借用的证据，只接受对象自己的证据", async () => {
  await withEbAuthority(async f => {
    const { p, local, policyDigest } = await prepareWorkbench(f, 1);
    const planner = await prepareDecisionFor(f, p, "seal_ready");
    const runId = String(planner.request.execution.fence.runId);
    // 对象自己的证据：该动作回执引用的产物；另一个产物存在于目录中，但不属于该动作（借用候选）
    const own = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, p.artifact.session_id, "该动作回执引用的产物", p.host, { chunkBytes: 4 });
    const foreign = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, p.artifact.session_id, "与该动作无关的产物", p.host, { chunkBytes: 4 });
    const body = { status: "unknown", host_id: p.host.id, tool_binding: { receipt: { result: { body: { artifactRef: own.content_ref } } } } };
    await f.driver.run("INSERT INTO action_intents(action_id,run_id,generation,status,body,updated_at) VALUES(?,?,?,?,?,?)", "动作:借用", runId, 1, "unknown", JSON.stringify(body), new Date().toISOString());
    const residual = await residualOf(local, p, "动作:借用");
    expect(residual).toMatchObject({ kind: "action", dispositionStatus: "not_disposed" });

    // 1) 伪造 policyDigest -> authorization_error
    await expect(dispose(f, p, residual, { approvedPolicyDigest: digest({ policy: "伪造处置策略" }), evidenceRefs: [own.content_ref] })).rejects.toMatchObject({ code: "authorization_error" });
    // 2) 借用其他对象的证据 -> authorization_error
    await expect(dispose(f, p, residual, { evidenceRefs: [foreign.content_ref] })).rejects.toMatchObject({ code: "authorization_error" });
    // 3) 自己的证据 + 真实 policyDigest -> 通过，且不得被记录两次
    await expect(dispose(f, p, residual, { evidenceRefs: [own.content_ref] })).resolves.toMatchObject({ dispositionStatus: "accepted_with_limitations" });
  });
}, 60_000);

test("零报告零产物的 deadline_exceeded / manual_review / cancelled 分派可用空证据处置并解除封板死锁", async () => {
  await withEbAuthority(async f => {
    const { p, local } = await prepareWorkbench(f, 2, 2);
    const cells = p.projected.bindings.map(binding => binding.cellId);
    expect(cells).toHaveLength(2);
    const assignments = [];
    for (const [index, cellId] of cells.entries()) {
      const created = await createPlannerAssignment(f, p, index);
      expect(JSON.parse((await f.driver.get<{ task_manifest: string }>("SELECT task_manifest FROM eb_assignments WHERE assignment_id=?", created.assignmentId))!.task_manifest)).toMatchObject({ coverageCellRefs: [cellId] });
      assignments.push(created);
    }
    for (const [index, phase] of (["deadline_exceeded", "manual_review", "cancelled"] as const).entries()) {
      const assignment = assignments[index % assignments.length]!;
      await markTerminal(f, assignment, phase);
      const residual = await residualOf(local, p, assignment.assignmentId);
      expect(residual).toMatchObject({ kind: "terminal", originalStatus: phase, dispositionStatus: "not_disposed" });
      // 空证据但缺少限制说明 -> validation_error（披露限制是零证据处置的前提）
      await expect(dispose(f, p, residual, { limitations: [] })).rejects.toMatchObject({ code: "validation_error" });
      await expect(dispose(f, p, residual)).resolves.toMatchObject({ originalStatus: phase, dispositionStatus: "accepted_with_limitations" });
    }
    // 第三个阶段落在第一个分派上：其第二个分派仍需处置才能清空残余
    for (const assignment of assignments) {
      const residual = await residualOf(local, p, assignment.assignmentId);
      if (residual.dispositionStatus === "not_disposed") await expect(dispose(f, p, residual)).resolves.toMatchObject({ dispositionStatus: "accepted_with_limitations" });
    }
    const before = await preflight(local, p);
    expect(before.residuals.every(residual => residual.dispositionStatus === "accepted_with_limitations")).toBe(true);
    expect(before.blockers.filter(blocker => /^(residual_incomplete|coverage_incomplete|coverage_undispatched)/.test(blocker))).toEqual([]);
    await expect(seal(f, p, local, await commitSealReady(f, p, local), before.residualManifestDigest)).resolves.toMatchObject({ phase: "source_set_frozen" });
  });
}, 90_000);

test("未闭合的 not_tested 覆盖单元阻断封板：从未派发报 coverage_undispatched:<cellId>，已派发但最新覆盖分派未处置报 coverage_incomplete:<cellId>，封板错误分别给出补救", async () => {
  await withEbAuthority(async f => {
    const { p, local } = await prepareWorkbench(f, 2);
    const [cellA, cellB] = p.projected.bindings.map(binding => binding.cellId) as [string, string];
    // 两个单元都从未派发：不得与“已派发未处置”混为同一个阻断码
    const virgin = await preflight(local, p);
    expect(virgin.blockers).toEqual(expect.arrayContaining([`coverage_undispatched:${cellA}`, `coverage_undispatched:${cellB}`]));
    expect(virgin.blockers.filter(blocker => blocker.startsWith("coverage_incomplete"))).toEqual([]);
    // 只分派并取消第一个单元；第二个单元从未分派
    const covered = await createPlannerAssignment(f, p, 0);
    await markTerminal(f, covered, "cancelled");
    const open = await preflight(local, p);
    expect(open.blockers).toEqual(expect.arrayContaining([`coverage_incomplete:${cellA}`, `coverage_undispatched:${cellB}`]));
    expect(open.blockers).not.toContain(`coverage_undispatched:${cellA}`);
    expect(open.blockers).not.toContain(`coverage_incomplete:${cellB}`);
    // 封板门禁先检查残余处置：已派发未处置的单元在封板时以 residual_incomplete 拒绝，走不到覆盖检查；
    // 两类缺口并列的封板文案由 describeCoverageGaps 负责，这里直接钉死其文案
    const { describeCoverageGaps } = await import("@taric/core");
    expect(describeCoverageGaps([`coverage_undispatched:${cellB}`, `coverage_incomplete:${cellA}`])).toBe(
      `覆盖单元未闭合：从未派发的覆盖单元：${cellB}（需 Planner 派发覆盖分派，或由操作员记录为 not_applicable）；最新覆盖分派未获处置的覆盖单元：${cellA}（需操作员处置该分派的残余）`,
    );
    expect(describeCoverageGaps([`coverage_undispatched:${cellB}`])).toBe(`覆盖单元未闭合：从未派发的覆盖单元：${cellB}（需 Planner 派发覆盖分派，或由操作员记录为 not_applicable）`);
    const intent = await commitSealReady(f, p, local);
    await expect(seal(f, p, local, intent, open.residualManifestDigest)).rejects.toMatchObject({ code: "residual_incomplete", message: expect.stringContaining(covered.assignmentId) });

    const residual = await residualOf(local, p, covered.assignmentId);
    await dispose(f, p, residual);
    const half = await preflight(local, p);
    expect(half.blockers).not.toContain(`coverage_incomplete:${cellA}`);
    expect(half.blockers).not.toContain(`coverage_undispatched:${cellA}`);
    expect(half.blockers).toContain(`coverage_undispatched:${cellB}`);
    // 残余已全部处置，但从未派派的单元仍未闭合 -> 封板仍拒绝，且错误只列出未派发这一类
    await expect(seal(f, p, local, intent, half.residualManifestDigest)).rejects.toMatchObject({
      code: "coverage_incomplete",
      message: expect.stringMatching(new RegExp(`^覆盖单元未闭合：从未派发[^；]*${cellB}`)),
    });
    await expect(seal(f, p, local, intent, half.residualManifestDigest)).rejects.toMatchObject({ message: expect.not.stringContaining("最新覆盖分派未获处置") });

    const second = await createPlannerAssignment(f, p, 1);
    await markTerminal(f, second, "deadline_exceeded");
    await dispose(f, p, await residualOf(local, p, second.assignmentId));
    const closed = await preflight(local, p);
    expect(closed.blockers.filter(blocker => /^(coverage_incomplete|coverage_undispatched)/.test(blocker))).toEqual([]);
    await expect(seal(f, p, local, intent, closed.residualManifestDigest)).resolves.toMatchObject({ phase: "source_set_frozen" });
  });
}, 90_000);
