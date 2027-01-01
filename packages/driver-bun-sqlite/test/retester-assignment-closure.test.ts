import { expect, test } from "bun:test";
import { uuidv7, retesterRosterName } from "../../core/dist/index.js";
import { withEbAuthority, uploadEbArtifact, claimEbStop, physicalProof, signEbPhysical } from "../../core/test/helpers/ez-buddy.mjs";
import { readyReview, applyStopDecision } from "./helpers/reviewer.js";
import { currentEbManager } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecisionFor, prepareQueuedDecision } from "./helpers/planner-decision.js";

import { createPrincipal } from "../../core/dist/index.js";
import { join } from "node:path";

/** 规划工作台项目内的夹具：host 与 operator 都绑定到该项目。 */
function scoped(f: any, p: any) {
  return { ...f, engagementId: p.engagementId, host: p.host, operator: p.actor };
}

/** 经 Planner 正式 dispatch 创建 Solver 分派，领取后在其 run-bound 会话内落盘 Tier 1 证据并写回候选发现。 */
async function submitCandidate(f: any, p: any, queued: any) {
  const pf = scoped(f, p);
  const { request: decision } = await prepareDecisionFor(f, p, "dispatch", {}, queued);
  const receipt = await f.dispatch("eb.planner.commit", p.host, decision);
  expect(receipt.kind).toBe("dispatch");
  const target = receipt.effect.assignments[0];
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: target.jobId });
  const sessionId = `报告会话:${execution.fence.runId}`;
  const host = createPrincipal("host", p.host.id, p.engagementId, ["content_read"], undefined, sessionId);
  await f.dispatch("artifact.session.bind", host, { engagement_id: p.engagementId, session_id: sessionId, root: f.engagementSessionRoot(p.engagementId, sessionId), mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: p.host.id });
  const tier1 = await uploadEbArtifact(pf, sessionId, "uid=0 响应正文", host);
  await f.dispatch("eb.roster.upsert", p.host, {
    engagementId: p.engagementId, requestId: `roster:${target.assignmentId}`, name: "solver-alpha", roleKind: "solver", state: "working",
    workGroupId: null, assignmentId: target.assignmentId, currentNodeId: null, modelProfileRef: null,
  });
  const submitted = await f.dispatch("eb.finding-candidate.submit", p.host, {
    engagementId: p.engagementId, requestId: `finding:${uuidv7()}`, assignmentId: target.assignmentId, runId: execution.fence.runId, authorMember: "solver-alpha",
    claim: {
      candidateId: uuidv7(), assetId: String(p.assets.assets[0].assetId), claimType: "authz_bypass", severity: "high", scopeRevision: String(p.scope.scope.scopeRevision),
      acceptanceCriteria: "复现越权读取", minimumEvidenceRefs: [tier1.content_ref], reproductionConditions: "匿名访问", limitations: [],
    },
  });
  return { assignmentId: target.assignmentId, jobId: target.jobId, execution, tier1, candidateId: submitted.candidateId, scopeRevision: String(p.scope.scope.scopeRevision) };
}

/** 同一 Solver 运行上再写回一个候选发现（复用已有分派、运行与花名册成员）。 */
async function submitAnotherCandidate(f: any, p: any, c: Awaited<ReturnType<typeof submitCandidate>>) {
  const pf = scoped(f, p);
  const submitted = await f.dispatch("eb.finding-candidate.submit", p.host, {
    engagementId: p.engagementId, requestId: `finding:${uuidv7()}`, assignmentId: c.assignmentId, runId: c.execution.fence.runId, authorMember: "solver-alpha",
    claim: {
      candidateId: uuidv7(), assetId: String(p.assets.assets[0].assetId), claimType: "authz_bypass", severity: "high", scopeRevision: c.scopeRevision,
      acceptanceCriteria: "复现越权写入", minimumEvidenceRefs: [c.tier1.content_ref], reproductionConditions: "匿名访问", limitations: [],
    },
  });
  return submitted.candidateId;
}

/** 规划工作台项目自带 concurrencyLimit=1 的真实计划；retester 流程在其 Planner 正式派发的 Solver 分派上运行。 */
async function retesterWorkbench(f: any) {
  const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 1, assetCount: 1 });
  return { p, queued };
}

async function retesterAuthorization(f: any) {
  return f.dispatch("eb.processing.authorize", f.operator, {
    engagementId: f.engagementId, requestId: `retester-auth:${uuidv7()}`, roles: ["retester"], sourceRefs: [],
    expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
    approvalRef: "测试批准模型", policyDigest: `sha256:${"c".repeat(64)}`,
  });
}

/** 夹具捷径：原分派结案时 completeJob 同时把作业与其 work_run 置为 completed，这里只补齐这两处以释放并发槽位。 */
async function releaseSlot(pf: any, jobId: string) {
  await pf.driver.run("UPDATE work_runs SET status='completed' WHERE work_item_id=(SELECT work_item_id FROM eb_jobs WHERE job_id=?) AND status NOT IN ('completed','failed','cancelled','lost')", jobId);
  await pf.driver.run("UPDATE eb_jobs SET status='completed',active_run_ref=NULL WHERE job_id=?", jobId);
}

async function rosterState(f: any, name: string) {
  return (await f.driver.get("SELECT state,assignment_id FROM eb_roster_members WHERE engagement_id=? AND name=?", f.engagementId, name))?.state;
}

test("行政 eb.job.enqueue 不再允许 kind=retester；复测只能由 reviewer 经 eb.retester.request 发起", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await retesterWorkbench(f);
    const pf = scoped(f, p);
    const auth = await retesterAuthorization(pf);
    await expect(f.dispatch("eb.job.enqueue", p.host, {
      engagementId: p.engagementId, requestId: `job:${uuidv7()}`, kind: "retester",
      input: { isolation: { isolationProfile: "clean_verify", inheritCookies: false, inheritSession: false, inheritFilesystem: false } },
      inputDigest: "sha256:" + "a".repeat(64), processingAuthorizationRef: auth.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
    })).rejects.toMatchObject({ code: "authorization_error" });

    const c = await submitCandidate(f, p, queued);
    await expect(f.dispatch("eb.retester.request", p.host, { engagementId: p.engagementId, requestId: `retest:${uuidv7()}`, candidateId: c.candidateId, initiatorRole: "solver" }))
      .rejects.toMatchObject({ code: "validation_error" });
    await expect(f.dispatch("eb.retester.request", p.host, { engagementId: p.engagementId, requestId: `retest:${uuidv7()}`, candidateId: uuidv7(), initiatorRole: "reviewer" }))
      .rejects.toMatchObject({ code: "validation_error" });
    const requested = await f.dispatch("eb.retester.request", p.host, { engagementId: p.engagementId, requestId: `retest:${uuidv7()}`, candidateId: c.candidateId, initiatorRole: "reviewer" });
    expect(requested).toMatchObject({ status: "requested", candidateId: c.candidateId, engagementId: p.engagementId });
    const pending = await f.dispatch("eb.retester.query", p.host, { engagementId: p.engagementId, status: "requested" });
    expect(pending.items).toEqual([expect.objectContaining({ retestRequestId: requested.retestRequestId, candidateId: c.candidateId, status: "requested", retestAssignmentId: null, jobId: null })]);
    // 同一候选不能重复发起复测
    await expect(f.dispatch("eb.retester.request", p.host, { engagementId: p.engagementId, requestId: `retest:${uuidv7()}`, candidateId: c.candidateId, initiatorRole: "reviewer" }))
      .rejects.toMatchObject({ code: "idempotency_conflict" });
  });
});

test("eb.retester.dispatch：并发槽位占满时 deferred_capacity，空闲时创建 retester 分派、绑定候选并计入容量", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await retesterWorkbench(f);
    const pf = scoped(f, p);
    const c = await submitCandidate(f, p, queued);
    const auth = await retesterAuthorization(pf);
    const requested = await pf.dispatch("eb.retester.request", pf.host, { engagementId: pf.engagementId, requestId: `retest:${uuidv7()}`, candidateId: c.candidateId, initiatorRole: "reviewer" });
    const dispatch = (requestId: string) => pf.dispatch("eb.retester.dispatch", pf.host, {
      engagementId: pf.engagementId, requestId, retestRequestId: requested.retestRequestId,
      processingAuthorizationRef: auth.processingAuthorizationRef, budget: { tokens: 500, bytes: 5000, costMicros: 1000, currency: "USD" },
    });

    // 原 Solver 分派仍占着唯一槽位：推迟而不超卖
    expect(await dispatch(`dispatch:${uuidv7()}`)).toMatchObject({ status: "deferred_capacity", engagementId: pf.engagementId, retestRequestId: requested.retestRequestId });
    expect(await pf.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=? AND kind='retester'", pf.engagementId)).toEqual({ count: 0 });
    expect(await rosterState(pf, retesterRosterName(c.candidateId))).toBeUndefined();

    // 原分派结案释放槽位后：正式创建 retester 分派，候选进入 linked_retest，花名册名写入 taskManifest.rosterName
    await releaseSlot(pf, c.jobId);
    const dispatched = await dispatch(`dispatch:${uuidv7()}`);
    expect(dispatched).toMatchObject({ status: "dispatched", engagementId: pf.engagementId, rosterName: retesterRosterName(c.candidateId) });
    const job = await pf.driver.get("SELECT kind,status,input_body FROM eb_jobs WHERE job_id=?", dispatched.jobId);
    expect(job.kind).toBe("retester");
    expect(job.status).toBe("queued");
    expect(JSON.parse(job.input_body).taskManifest).toMatchObject({ species: "retester", rosterName: retesterRosterName(c.candidateId) });
    const assignment = await pf.driver.get("SELECT assignment_id,phase FROM eb_assignments WHERE assignment_id=?", dispatched.assignmentId);
    expect(assignment.phase).toBe("executing");
    const candidate = await pf.driver.get("SELECT status,retest_assignment_id FROM eb_finding_candidates WHERE engagement_id=? AND candidate_id=?", pf.engagementId, c.candidateId);
    expect(candidate).toEqual({ status: "linked_retest", retest_assignment_id: dispatched.assignmentId });
    const requestRow = await pf.driver.get("SELECT status,retest_assignment_id FROM eb_retest_requests WHERE engagement_id=? AND request_id=?", pf.engagementId, requested.retestRequestId);
    expect(requestRow).toEqual({ status: "dispatched", retest_assignment_id: dispatched.assignmentId });

    // retester 作业占用并发槽位：再次分派另一个候选必须推迟
    const other = await submitAnotherCandidate(f, p, c);
    const otherRequested = await pf.dispatch("eb.retester.request", pf.host, { engagementId: pf.engagementId, requestId: `retest:${uuidv7()}`, candidateId: other, initiatorRole: "reviewer" });
    expect(await pf.dispatch("eb.retester.dispatch", pf.host, {
      engagementId: pf.engagementId, requestId: `dispatch:${uuidv7()}`, retestRequestId: otherRequested.retestRequestId,
      processingAuthorizationRef: auth.processingAuthorizationRef, budget: { tokens: 500, bytes: 5000, costMicros: 1000, currency: "USD" },
    })).toMatchObject({ status: "deferred_capacity" });
  });
});

test("retester 分派全链路：领取、报告受理置 waiting_continuation、终态决策置 retired 并结清候选屏障", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await retesterWorkbench(f);
    const pf = scoped(f, p);
    const c = await submitCandidate(f, p, queued);
    const auth = await retesterAuthorization(pf);
    const requested = await pf.dispatch("eb.retester.request", pf.host, { engagementId: pf.engagementId, requestId: `retest:${uuidv7()}`, candidateId: c.candidateId, initiatorRole: "reviewer" });
    await releaseSlot(pf, c.jobId);
    const dispatched = await pf.dispatch("eb.retester.dispatch", pf.host, {
      engagementId: pf.engagementId, requestId: `dispatch:${uuidv7()}`, retestRequestId: requested.retestRequestId,
      processingAuthorizationRef: auth.processingAuthorizationRef, budget: { tokens: 500, bytes: 5000, costMicros: 1000, currency: "USD" },
    });
    expect(dispatched.status).toBe("dispatched");
    const assignment = await pf.dispatch("eb.assignment.query", pf.host, { engagementId: pf.engagementId, assignmentId: dispatched.assignmentId });
    await pf.dispatch("eb.roster.upsert", pf.host, {
      engagementId: pf.engagementId, requestId: `roster:${dispatched.assignmentId}`, name: dispatched.rosterName, roleKind: "retester", state: "working",
      workGroupId: null, assignmentId: dispatched.assignmentId, currentNodeId: null, modelProfileRef: null,
    });

    // 领取 + 报告受理（含 launch/stop 副作用与 validateExecution）对 retester 作业全链路可用；花名册进入 waiting_continuation
    const r = await readyReview(pf, { assignment });
    expect(r.execution.kind).toBe("review");
    expect(await rosterState(pf, dispatched.rosterName)).toBe("waiting_continuation");

    // 终态决策：花名册进入 retired，候选 closed，配对 eb_candidates 屏障结清
    const { receipt } = await applyStopDecision(pf, r, ["verified"]);
    expect(receipt.phase).toBe("verified_complete");
    expect(await rosterState(pf, dispatched.rosterName)).toBe("retired");
    expect(await pf.driver.get("SELECT status,disposition FROM eb_finding_candidates WHERE engagement_id=? AND candidate_id=?", pf.engagementId, c.candidateId)).toEqual({ status: "closed", disposition: "confirmed" });
    const paired = await pf.driver.get("SELECT consumer_state FROM eb_candidates WHERE engagement_id=? AND candidate_id=?", pf.engagementId, c.candidateId);
    expect(paired.consumer_state).toBe("completed");
  });
});

test("悬空的 queued/working/settling 执行花名册成员以 roster_dangling 阻断封板", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2, assetCount: 1 });
    const { request } = await prepareDecisionFor(f, p, "seal_ready", { content: { kind: "seal_ready", targets: [], reason: "保存封板意图" } }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.kind).toBe("seal_ready");
    await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId, requestId: "roster:dangling", name: "solver-ghost", roleKind: "solver", state: "queued",
      workGroupId: null, assignmentId: "01900000-0000-7000-8000-0000000000ff", currentNodeId: null, modelProfileRef: null,
    });
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const preflight = await f.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.controlRevision, executionGeneration: control.executionGeneration });
    expect(preflight.blockers).toContain("roster_dangling:solver-ghost");
    // 系统成员（observer/reviewer/planner）不参与执行花名册门禁
    await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId, requestId: "roster:observer", name: "observer", roleKind: "system", state: "working",
      workGroupId: null, assignmentId: null, currentNodeId: null, modelProfileRef: null,
    });
    const preflight2 = await f.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.controlRevision, executionGeneration: control.executionGeneration });
    expect(preflight2.blockers.filter((b: string) => b.startsWith("roster_dangling:"))).toEqual(["roster_dangling:solver-ghost"]);
  });
});

test("retester 运行被物理收敛取消：释放槽位、分派取消、花名册 retired、候选以 dismissed 结清屏障", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await retesterWorkbench(f);
    const pf = scoped(f, p);
    const c = await submitCandidate(f, p, queued);
    const auth = await retesterAuthorization(pf);
    const requested = await pf.dispatch("eb.retester.request", pf.host, { engagementId: pf.engagementId, requestId: `retest:${uuidv7()}`, candidateId: c.candidateId, initiatorRole: "reviewer" });
    await releaseSlot(pf, c.jobId);
    const dispatched = await pf.dispatch("eb.retester.dispatch", pf.host, {
      engagementId: pf.engagementId, requestId: `dispatch:${uuidv7()}`, retestRequestId: requested.retestRequestId,
      processingAuthorizationRef: auth.processingAuthorizationRef, budget: { tokens: 500, bytes: 5000, costMicros: 1000, currency: "USD" },
    });
    expect(dispatched.status).toBe("dispatched");
    await pf.dispatch("eb.roster.upsert", pf.host, {
      engagementId: pf.engagementId, requestId: `roster:${dispatched.assignmentId}`, name: dispatched.rosterName, roleKind: "retester", state: "working",
      workGroupId: null, assignmentId: dispatched.assignmentId, currentNodeId: null, modelProfileRef: null,
    });
    const execution = await pf.dispatch("eb.job.claim", pf.host, { engagementId: pf.engagementId, jobId: dispatched.jobId });
    const stop = await claimEbStop(pf, { execution });
    const reconcile = signEbPhysical("eb.execution.reconcile", {
      ...await currentEbManager(pf), requestId: uuidv7(), fence: execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef,
      observation: await physicalProof(pf, { state: "unbound" }, "absent"), outcome: "cancelled",
    });
    expect(await pf.dispatch("eb.execution.reconcile", pf.host, reconcile)).toMatchObject({ executionTerminal: true, runStatus: "cancelled" });
    expect(await pf.driver.get("SELECT status,active_run_ref FROM eb_jobs WHERE job_id=?", dispatched.jobId)).toEqual({ status: "failed", active_run_ref: null });
    expect((await pf.driver.get("SELECT phase FROM eb_assignments WHERE assignment_id=?", dispatched.assignmentId)).phase).toBe("cancelled");
    expect(await rosterState(pf, dispatched.rosterName)).toBe("retired");
    expect(await pf.driver.get("SELECT status,disposition FROM eb_finding_candidates WHERE engagement_id=? AND candidate_id=?", pf.engagementId, c.candidateId)).toEqual({ status: "closed", disposition: "dismissed" });
    expect((await pf.driver.get("SELECT consumer_state FROM eb_candidates WHERE engagement_id=? AND candidate_id=?", pf.engagementId, c.candidateId)).consumer_state).toBe("completed");
    // 槽位已释放：另一个候选的复测可以正式分派
    const other = await submitAnotherCandidate(f, p, c);
    const otherRequested = await pf.dispatch("eb.retester.request", pf.host, { engagementId: pf.engagementId, requestId: `retest:${uuidv7()}`, candidateId: other, initiatorRole: "reviewer" });
    expect(await pf.dispatch("eb.retester.dispatch", pf.host, {
      engagementId: pf.engagementId, requestId: `dispatch:${uuidv7()}`, retestRequestId: otherRequested.retestRequestId,
      processingAuthorizationRef: auth.processingAuthorizationRef, budget: { tokens: 500, bytes: 5000, costMicros: 1000, currency: "USD" },
    })).toMatchObject({ status: "dispatched", rosterName: retesterRosterName(other) });
  });
});
