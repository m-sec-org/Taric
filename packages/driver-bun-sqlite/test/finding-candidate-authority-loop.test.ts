import { expect, test } from "bun:test";
import { uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority, prepareEbReport, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";
import { join } from "node:path";

const ARTIFACT_REF_RE = /^[0-9a-f-]{36}@v[1-9][0-9]*$/;

/** 在同一范围修订下建立第二个 Solver 分派及其 run-bound 会话，用于构造"其他分派的私有证据"。 */
async function prepareForeignRun(f: any, a: any) {
  const control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
  const assignment = await f.dispatch("eb.assignment.create", f.host, { ...a.request, requestId: uuidv7(), expectedRevision: control.controlRevision });
  const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
  const sessionId = `外部会话:${execution.fence.runId}`;
  await f.dispatch("artifact.session.bind", f.host, {
    engagement_id: f.engagementId, session_id: sessionId, root: join(f.contentRoot, sessionId), mode: "run-bound",
    work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: f.host.id,
  });
  return { assignment, execution, sessionId };
}

function claimFor(a: any, evidenceRefs: string[], overrides: Record<string, unknown> = {}) {
  return {
    candidateId: uuidv7(),
    assetId: "01900000-0000-7000-8000-0000000000a1",
    claimType: "authz_bypass",
    severity: "high",
    scopeRevision: String(a.scopeRevision.id),
    acceptanceCriteria: "复现越权读取并保存原始响应",
    minimumEvidenceRefs: evidenceRefs,
    reproductionConditions: "匿名访问目标接口",
    limitations: [],
    ...overrides,
  };
}

/** 读取当前执行代际的候选 intake 水位后再读取候选屏障（屏障要求水位精确一致）。 */
async function barrier(f: any, executionGeneration: number) {
  const watermark = await f.driver.get("SELECT COALESCE(MAX(intake_sequence),0) AS w FROM eb_candidates WHERE engagement_id=? AND execution_generation=?", f.engagementId, executionGeneration);
  return f.dispatch("eb.candidate.barrier", f.host, { engagementId: f.engagementId, executionGeneration, expectedIntakeWatermark: Number(watermark.w) });
}

test("submit_finding_candidate：同 run 的 Tier 1 <uuid>@vN 证据写入 open 候选并登记协同通知与候选屏障", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f, { chunkBytes: 64 });
    const tier1 = await uploadEbArtifact(f, a.sessionId, "uid=0 响应正文", a.host);
    expect(tier1.content_ref).toMatch(ARTIFACT_REF_RE);
    await f.dispatch("eb.roster.upsert", f.host, {
      engagementId: f.engagementId, requestId: `roster:${a.assignmentId}`, name: "solver-alpha", roleKind: "solver", state: "working",
      workGroupId: null, assignmentId: a.assignmentId, currentNodeId: null, modelProfileRef: null,
    });
    const control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });

    const submit = (requestId: string) => f.dispatch("eb.finding-candidate.submit", f.host, {
      engagementId: f.engagementId, requestId, assignmentId: a.assignmentId, runId: a.execution.fence.runId, authorMember: "solver-alpha",
      claim: claimFor(a, [tier1.content_ref]),
    });
    const first = await submit(`finding:${uuidv7()}`);
    expect(first).toMatchObject({ status: "open", revision: 1, duplicate: false, intakeSequence: 1, engagementId: f.engagementId });
    expect(first.candidateId).toMatch(/^[0-9a-f-]{36}$/);

    // 同一 requestId 重放幂等，不产生第二条候选
    const replay = await f.dispatch("eb.finding-candidate.submit", f.host, {
      engagementId: f.engagementId, requestId: first.requestId, assignmentId: a.assignmentId, runId: a.execution.fence.runId, authorMember: "solver-alpha",
      claim: claimFor(a, [tier1.content_ref], { candidateId: first.candidateId }),
    });
    expect(replay).toMatchObject({ candidateId: first.candidateId, duplicate: true });

    const row = await f.driver.get("SELECT assignment_id,run_id,status,claim_body,evidence_refs FROM eb_finding_candidates WHERE engagement_id=? AND candidate_id=?", f.engagementId, first.candidateId);
    expect(row.status).toBe("open");
    expect(row.assignment_id).toBe(a.assignmentId);
    expect(row.run_id).toBe(a.execution.fence.runId);
    expect(JSON.parse(row.evidence_refs)).toEqual([tier1.content_ref]);
    const count = await f.driver.get("SELECT COUNT(*) AS count FROM eb_finding_candidates WHERE engagement_id=?", f.engagementId);
    expect(Number(count.count)).toBe(1);

    // 同事务登记 eb_candidates(unresolved) 与真实 Solver 花名册名的 finding_candidate_notice
    const candidate = await f.driver.get("SELECT scope_disposition,consumer_state FROM eb_candidates WHERE engagement_id=? AND candidate_id=?", f.engagementId, first.candidateId);
    expect(JSON.parse(candidate.scope_disposition)).toEqual({ kind: "unresolved" });
    const notice = await f.driver.get("SELECT kind,author_member,assignment_id,correlation_id FROM eb_collab_messages WHERE engagement_id=? AND correlation_id=?", f.engagementId, first.candidateId);
    expect(notice).toEqual({ kind: "finding_candidate_notice", author_member: "solver-alpha", assignment_id: a.assignmentId, correlation_id: first.candidateId });
    const queried = await f.dispatch("eb.finding-candidate.query", f.host, { engagementId: f.engagementId, assignmentId: a.assignmentId });
    expect(queried.items.map((item: any) => item.candidateId)).toEqual([first.candidateId]);
    expect(queried.items[0]).toMatchObject({ status: "open", authorMember: "solver-alpha", evidenceRefs: [tier1.content_ref] });

    // 未结案的候选进入候选屏障（unresolved）
    expect(await barrier(f, control.executionGeneration)).toMatchObject({ unresolvedCount: 1, unresolvedCandidateIds: [first.candidateId] });
  });
});

test("submit_finding_candidate 拒绝其他分派的私有证据、Tier 2 证据与不属于自己的 runId，且不留下任何候选", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f, { chunkBytes: 64 });
    const foreign = await prepareForeignRun(f, a);
    const foreignPrivate = await uploadEbArtifact(f, foreign.sessionId, "其他分派的私有响应", f.host);
    const tier2 = await uploadEbArtifact(f, a.sessionId, JSON.stringify({ version: "eb.command.evidence/1", exitCode: 0, stdout: "uid=0" }), a.host, { category: "command-evidence" });
    await f.dispatch("eb.roster.upsert", f.host, {
      engagementId: f.engagementId, requestId: `roster:${a.assignmentId}`, name: "solver-alpha", roleKind: "solver", state: "working",
      workGroupId: null, assignmentId: a.assignmentId, currentNodeId: null, modelProfileRef: null,
    });
    const submit = (claim: any, runId = a.execution.fence.runId) => f.dispatch("eb.finding-candidate.submit", f.host, {
      engagementId: f.engagementId, requestId: `finding:${uuidv7()}`, assignmentId: a.assignmentId, runId, authorMember: "solver-alpha", claim,
    });

    // 跨分派私有证据盗用
    await expect(submit(claimFor(a, [foreignPrivate.content_ref]))).rejects.toMatchObject({ code: "authorization_error" });
    // Tier 2 命令证据不得作为 Finding 最低证据
    await expect(submit(claimFor(a, [tier2.content_ref]))).rejects.toMatchObject({ code: "authorization_error" });
    // sha256: 旧格式引用被合同拒绝
    await expect(submit(claimFor(a, [`sha256:${"a".repeat(64)}`]))).rejects.toMatchObject({ code: "validation_error" });
    // runId 必须属于 assignmentId 的分派
    await expect(submit(claimFor(a, [foreignPrivate.content_ref]), foreign.execution.fence.runId)).rejects.toMatchObject({ code: "authorization_error" });

    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_finding_candidates WHERE engagement_id=?", f.engagementId)).toEqual({ count: 0 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_candidates WHERE engagement_id=? AND policy_revision LIKE 'finding-candidate:%'", f.engagementId)).toEqual({ count: 0 });
  });
});

test("eb.finding-candidate.dispose 将候选 open -> closed 并同事务结清 eb_candidates 屏障", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f, { chunkBytes: 64 });
    const tier1 = await uploadEbArtifact(f, a.sessionId, "uid=0 响应正文", a.host);
    await f.dispatch("eb.roster.upsert", f.host, {
      engagementId: f.engagementId, requestId: `roster:${a.assignmentId}`, name: "solver-alpha", roleKind: "solver", state: "working",
      workGroupId: null, assignmentId: a.assignmentId, currentNodeId: null, modelProfileRef: null,
    });
    const control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    const submitted = await f.dispatch("eb.finding-candidate.submit", f.host, {
      engagementId: f.engagementId, requestId: `finding:${uuidv7()}`, assignmentId: a.assignmentId, runId: a.execution.fence.runId, authorMember: "solver-alpha",
      claim: claimFor(a, [tier1.content_ref]),
    });
    expect(await barrier(f, control.executionGeneration)).toMatchObject({ unresolvedCount: 1 });

    const disposed = await f.dispatch("eb.finding-candidate.dispose", f.host, {
      engagementId: f.engagementId, requestId: `dispose:${uuidv7()}`, candidateId: submitted.candidateId, expectedRevision: 1,
      disposition: "dismissed", reason: "独立复核判定证据不足",
    });
    expect(disposed).toMatchObject({ candidateId: submitted.candidateId, status: "closed", revision: 2, disposition: "dismissed" });

    // 候选屏障同事务结清：unresolved 归零，封板不再被 candidate_incomplete 阻塞
    expect(await barrier(f, control.executionGeneration)).toMatchObject({ unresolvedCount: 0, unresolvedCandidateIds: [] });
    const row = await f.driver.get("SELECT status,disposition,disposition_reason FROM eb_finding_candidates WHERE engagement_id=? AND candidate_id=?", f.engagementId, submitted.candidateId);
    expect(row).toEqual({ status: "closed", disposition: "dismissed", disposition_reason: "独立复核判定证据不足" });
    const paired = await f.driver.get("SELECT consumer_state,scope_disposition FROM eb_candidates WHERE engagement_id=? AND candidate_id=?", f.engagementId, submitted.candidateId);
    expect(paired.consumer_state).toBe("completed");
    expect(JSON.parse(paired.scope_disposition).kind).not.toBe("unresolved");

    // 已关闭候选不可重复处置
    await expect(f.dispatch("eb.finding-candidate.dispose", f.host, {
      engagementId: f.engagementId, requestId: `dispose:${uuidv7()}`, candidateId: submitted.candidateId, expectedRevision: 2,
      disposition: "confirmed", reason: "再次处置",
    })).rejects.toMatchObject({ code: "conflict" });
  });
});
