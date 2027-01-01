import type { EbJobExecution } from "@taric/schemas";
import { expect, test } from "bun:test";
import { withEbAuthority, enqueueEbJob } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];

test("同一冻结任务只允许一个有效 WorkRun owner", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const job = await enqueueEbJob(f, "review", { reportId: "报告一" });
    const other = await f.secondConnection();
    const request = { engagementId: f.engagementId, jobId: job.jobId };
    const results = await Promise.allSettled([f.dispatch("eb.job.claim", f.host, request), other.dispatch("eb.job.claim", f.host, request)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
});

test("冻结输入变化新建任务且提交回执可查询对账", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const first = await enqueueEbJob(f, "review", { reportId: "报告一" });
    const second = await enqueueEbJob(f, "review", { reportId: "报告二" });
    expect(second.jobId).not.toBe(first.jobId);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: first.jobId });
    const request = { engagementId: f.engagementId, requestId: "提交一", execution, result: { verdict: "完成" } };
    const result = await f.dispatch("eb.job.commit", f.host, request);
    await f.closeAndReopen();
    expect(await f.dispatch("eb.job.commit", f.host, request)).toEqual(result);
    const queried = await f.dispatch("eb.job.query", f.host, { engagementId: f.engagementId, jobId: first.jobId });
    expect(queried.status).toBe("completed");
    expect(queried.result).toEqual({ verdict: "完成" });
    expect(queried.resultDigest).toBe(ebDigest({ verdict: "完成" }));
    await expect(f.dispatch("eb.job.commit", f.host, { ...request, result: { verdict: "篡改" } })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: first.jobId })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("Solver 分派与启动意图同事务且没有虚构物理身份", async () => {
  const { createEbAssignment } = await import("../../core/test/helpers/ez-buddy.mjs");
  await withEbAuthority(async (f: Fixture) => {
    const assignment = await createEbAssignment(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
    const effects = await f.driver.all("SELECT * FROM eb_runtime_effects WHERE run_id=?", execution.fence.runId);
    expect(effects).toHaveLength(1);
    expect(JSON.parse(effects[0].identity_body)).toEqual({ state: "unbound" });
    expect(effects[0].kind).toBe("launch");
    expect(effects[0].assignment_id).toBe(assignment.assignmentId);
    const run = await f.store.getWorkRun(execution.fence.runId);
    expect(run.scope_revision_ref).toBe(assignment.request.scopeRevision);
    expect(run.attempt_ref).toBe(execution.fence.attemptId);
  });
});

test("行政 Job claim 返回 canonical 类别并同事务创建共用启动意图", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const job = await enqueueEbJob(f, "review", { reportId: "审核来源" });
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    expect(execution.kind).toBe("review");
    const effects = await f.driver.all("SELECT * FROM eb_runtime_effects WHERE run_id=?", execution.fence.runId);
    expect(effects).toHaveLength(1);
    expect(effects[0].assignment_id).toBeNull();
    expect(effects[0].kind).toBe("launch");
    expect(JSON.parse(effects[0].identity_body)).toEqual({ state: "unbound" });
  });
});

test("执行提交拒绝跨 canonical 类别伪造执行投影", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const assignment = await createEbAssignment(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
    await expect(f.dispatch("eb.job.commit", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      execution: { ...execution, kind: "review" },
      result: { summary: "伪造行政类别" },
    })).rejects.toMatchObject({ code: "stale_version" });
  });
});

import { createPrincipal, uuidv7 } from "@taric/core";
import { digest } from "../../core/dist/ez-buddy/digest.js";
import { readyEbAuthority, createEbScope, uploadEbArtifact, ebDigest, createEbAssignment } from "../../core/test/helpers/ez-buddy.mjs";

async function processingJob(f: Fixture, sourceRefs: string[] = [], expiresAt = new Date(Date.now() + 7200000).toISOString()) {
  await readyEbAuthority(f);
  const request = { engagementId: f.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs, expiresAt, budget: { tokens: 1000 }, policyDigest: ebDigest({ policy: "只处理批准来源" }) };
  const authorization = await f.dispatch("eb.processing.authorize", f.operator, request);
  const input = { reportId: "固定报告", sourceRefs };
  const enqueue = { engagementId: f.engagementId, requestId: uuidv7(), kind: "review", input, inputDigest: ebDigest(input), ...authorization, budget: request.budget };
  const job = await f.dispatch("eb.job.enqueue", f.host, enqueue);
  return { ...job, enqueue, authorization, request };
}
async function advanceClock(f: Fixture, ms: number) {
  const at = Date.parse(await f.driver.now()) + ms;
  f.driver.now = async () => new Date(at).toISOString();
}
async function bindProcessingSession(f: Fixture, execution: EbJobExecution, sessionId = "处理会话") {
  const host = createPrincipal("host", f.host.id, f.engagementId, ["content_read"], undefined, sessionId);
  await f.dispatch("artifact.session.bind", host, { engagement_id: f.engagementId, session_id: sessionId, root: `${f.sessionRoot()}/${sessionId}`, mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: f.host.id });
  return host;
}

test("生产摘要直接用于处理授权和冻结任务且拒绝裸摘要或双前缀", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await readyEbAuthority(f);
    const authorizationRequest = { engagementId: f.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [], expiresAt: new Date(Date.now() + 60000).toISOString(), budget: { tokens: 1000 }, policyDigest: digest({ policy: "固定策略" }) };
    const authorization = await f.dispatch("eb.processing.authorize", f.operator, authorizationRequest);
    const input = { reportId: "生产摘要合同" };
    const request = { engagementId: f.engagementId, requestId: uuidv7(), kind: "review", input, inputDigest: digest(input), ...authorization, budget: authorizationRequest.budget };
    const job = await f.dispatch("eb.job.enqueue", f.host, request);
    expect((await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId })).input).toEqual(input);
    for (const policyDigest of [authorizationRequest.policyDigest.slice(7), `sha256:${authorizationRequest.policyDigest}`]) await expect(f.dispatch("eb.processing.authorize", f.operator, { ...authorizationRequest, requestId: uuidv7(), policyDigest })).rejects.toMatchObject({ code: "validation_error" });
    for (const inputDigest of [request.inputDigest.slice(7), `sha256:${request.inputDigest}`]) await expect(f.dispatch("eb.job.enqueue", f.host, { ...request, requestId: uuidv7(), inputDigest })).rejects.toMatchObject({ code: "validation_error" });
  });
});

test("目标授权过期后批准审核仍可续租、绑定会话、发布并提交", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const { roe } = await createEbScope(f);
    const job = await processingJob(f, [roe.content_ref]);
    await advanceClock(f, 3600001);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    const host = await bindProcessingSession(f, execution);
    await f.dispatch("work.renew", host, { engagement_id: f.engagementId, work_run_id: execution.fence.runId, generation: execution.fence.generation });
    await f.dispatch("work.transition", host, { engagement_id: f.engagementId, work_run_id: execution.fence.runId, generation: execution.fence.generation, status: "running" });
    const artifact = await uploadEbArtifact(f, "处理会话", "已批准审核的精确输出", host);
    expect(artifact.work_run_id).toBe(execution.fence.runId);
    expect(artifact.attempt_id).toBe(execution.fence.attemptId);
    await f.dispatch("eb.job.commit", host, { engagementId: f.engagementId, requestId: uuidv7(), execution, result: { summary: "已完成" } });
    expect((await f.store.getWorkRun(execution.fence.runId)).status).toBe("completed");
    const query = await f.dispatch("eb.job.query", host, { engagementId: f.engagementId, jobId: job.jobId });
    expect(query.status).toBe("completed");
  });
});

test("行政读取逐页校验来源集合和完整栅栏而不授予目标动作", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await createEbScope(f);
    const source = await uploadEbArtifact(f, "授权正文", "甲".repeat(18000));
    const forbidden = await uploadEbArtifact(f, "授权正文", "未批准的历史正文");
    const job = await processingJob(f, [source.content_ref]);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    const request = { engagementId: f.engagementId, execution, sourceRef: source.content_ref };
    await f.closeAndReopen();
    const first = await f.dispatch("eb.processing.read", f.host, request);
    expect(Buffer.from(first.data, "base64").length).toBe(16384);
    expect(first.nextOffset).toBe(16384);
    const parts = [Buffer.from(first.data, "base64")];
    let nextOffset = first.nextOffset;
    while (nextOffset !== undefined) {
      const page = await f.dispatch("eb.processing.read", f.host, { ...request, offset: nextOffset });
      parts.push(Buffer.from(page.data, "base64"));
      nextOffset = page.nextOffset;
    }
    expect(Buffer.concat(parts).toString()).toBe("甲".repeat(18000));
    await expect(f.dispatch("eb.processing.read", f.host, { ...request, sourceRef: forbidden.content_ref })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.processing.read", f.host, { ...request, execution: { ...execution, input: { reportId: "篡改" } } })).rejects.toMatchObject({ code: "stale_version" });
    await expect(f.dispatch("action.host-decision", f.host, { engagement_id: f.engagementId, action_id: uuidv7(), work_run_id: execution.fence.runId, generation: 1, status: "authorized", host_decision_ref: "人工批准", mode: "host_hitl" })).rejects.toMatchObject({ code: "authorization_error" });
    await advanceClock(f, 60001);
    await expect(f.dispatch("eb.processing.read", f.host, { ...request, offset: 16384 })).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("缺少物理清理证明时行政失联执行拒绝接管且旧执行不能写入", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const job = await processingJob(f);
    const first = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    const host = await bindProcessingSession(f, first);
    const begun = await f.dispatch("artifact.store.begin", host, { engagement_id: f.engagementId, session_id: "处理会话", payload_kind: "text", media_type: "text/plain" });
    await advanceClock(f, 60001);
    await expect(f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId })).rejects.toMatchObject({ code: "conflict" });
    await expect(f.store.reclaimWorkRun(first.fence.runId, f.host.id, "行政接管")).rejects.toMatchObject({ code: "conflict" });
    expect(await f.driver.all("SELECT attempt_id FROM attempts WHERE run_id=?", first.fence.runId)).toHaveLength(1);
    await expect(f.dispatch("eb.job.commit", host, { engagementId: f.engagementId, requestId: uuidv7(), execution: first, result: {} })).rejects.toMatchObject({ code: "stale_version" });
    await expect(f.dispatch("artifact.store.append", host, { engagement_id: f.engagementId, session_id: "处理会话", upload_id: begun.upload_id, ordinal: 0, data: "eA==", chunk_hash: `sha256:${"a".repeat(64)}` })).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("业务失败重试新建 run 且新 generation 不能挽救旧 run 栅栏", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const job = await processingJob(f);
    const first = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    await f.dispatch("work.transition", f.host, { engagement_id: f.engagementId, work_run_id: first.fence.runId, generation: 1, status: "failed" });
    const second = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    expect(second.fence.runId).not.toBe(first.fence.runId);
    expect(second.fence.generation).toBe(1);
    await expect(f.dispatch("eb.job.commit", f.host, { engagementId: f.engagementId, requestId: uuidv7(), execution: first, result: {} })).rejects.toMatchObject({ code: "stale_version" });
    await expect(f.store.reclaimWorkRun(first.fence.runId, f.host.id, "旧执行接管")).rejects.toBeDefined();
  });
});

test("授权拒绝 Solver、未批准角色、过期预算变更、跨项目和额外权限字段", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const job = await processingJob(f);
    await expect(f.dispatch("eb.processing.authorize", f.host, { ...job.request, requestId: uuidv7() })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.processing.authorize", f.operator, { ...job.request, requestId: uuidv7(), roles: ["solver"] })).rejects.toMatchObject({ code: "validation_error" });
    for (const patch of [{ kind: "planner" }, { kind: "solver" }, { kind: "__proto__" }, { budget: { tokens: 2000 } }, { processingAuthorizationRef: uuidv7() }]) await expect(f.dispatch("eb.job.enqueue", f.host, { ...job.enqueue, requestId: uuidv7(), ...patch })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.job.enqueue", f.host, { ...job.enqueue, requestId: uuidv7(), host: "伪造主机" })).rejects.toMatchObject({ code: "validation_error" });
    await expect(f.dispatch("eb.job.enqueue", { ...f.host }, job.enqueue)).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.job.claim", createPrincipal("host", "外部主机", uuidv7()), { engagementId: f.engagementId, jobId: job.jobId })).rejects.toMatchObject({ code: "authorization_error" });
    await advanceClock(f, 7200001);
    await expect(f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("创建分派和 claim 均检查当前范围与启动门并原子回滚启动意图", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const assignment = await createEbAssignment(f);
    await expect(f.dispatch("eb.assignment.create", f.host, { ...assignment.request, requestId: uuidv7(), expectedRevision: assignment.revision + 1 })).rejects.toMatchObject({ code: "stale_version" });
    await f.driver.exec("CREATE TRIGGER eb_launch_failure BEFORE INSERT ON eb_runtime_effects BEGIN SELECT RAISE(ABORT,'启动意图故障'); END");
    await expect(f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId })).rejects.toMatchObject({ code: "internal_error" });
    expect(await f.driver.all("SELECT run_id FROM work_runs WHERE work_item_id=?", assignment.workItemId)).toHaveLength(0);
    expect((await f.driver.get("SELECT active_run_ref FROM eb_jobs WHERE job_id=?", assignment.jobId)).active_run_ref).toBeNull();
    await f.driver.exec("DROP TRIGGER eb_launch_failure");
    await advanceClock(f, 3600001);
    await expect(f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId })).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("目标启动门关闭仍允许批准行政处理但拒绝 Solver", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const assignment = await createEbAssignment(f);
    const administrative = await processingJob(f);
    await f.dispatch("eb.authority.activate", f.host, f.activation({ requestId: uuidv7(), expectedRevision: assignment.revision, recoveryIncarnation: "恢复二" }));
    await expect(f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId })).rejects.toMatchObject({ code: "conflict" });
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: administrative.jobId });
    expect(execution.fence.managerEpoch).toBe(2);
    await f.dispatch("work.renew", f.host, { engagement_id: f.engagementId, work_run_id: execution.fence.runId, generation: execution.fence.generation });
    expect((await f.dispatch("eb.job.commit", f.host, { engagementId: f.engagementId, requestId: uuidv7(), execution, result: { summary: "目标停止后收尾" } })).result.summary).toBe("目标停止后收尾");
  });
});

test("提交审计故障同时回滚结果、Job、WorkRun、Attempt 与请求号", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const job = await processingJob(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    const request = { engagementId: f.engagementId, requestId: uuidv7(), execution, result: { summary: "事务结果" } };
    await f.driver.exec("CREATE TRIGGER eb_commit_failure BEFORE INSERT ON events WHEN NEW.event_type='eb.job.commit' BEGIN SELECT RAISE(ABORT,'结果审计故障'); END");
    await expect(f.dispatch("eb.job.commit", f.host, request)).rejects.toMatchObject({ code: "internal_error" });
    expect(await f.driver.get("SELECT * FROM eb_job_results WHERE job_id=?", job.jobId)).toBeFalsy();
    expect(await f.driver.get("SELECT * FROM eb_authority_requests WHERE request_id=?", request.requestId)).toBeFalsy();
    expect((await f.store.getWorkRun(execution.fence.runId)).status).toBe("claimed");
    expect((await f.driver.get("SELECT status FROM attempts WHERE attempt_id=?", execution.fence.attemptId)).status).toBe("claimed");
    expect((await f.dispatch("eb.job.query", f.host, { engagementId: f.engagementId, jobId: job.jobId })).status).toBe("running");
    await f.driver.exec("DROP TRIGGER eb_commit_failure");
    expect((await f.dispatch("eb.job.commit", f.host, request)).result).toEqual(request.result);
  });
});

test("公开完成转换不能绕过行政和 Solver 任务结果的原子提交", async () => {
  for (const kind of ["review", "solver"]) {
    await withEbAuthority(async (f: Fixture) => {
      const job = kind === "solver" ? await createEbAssignment(f) : await processingJob(f);
      const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
      await expect(f.dispatch("work.transition", f.host, { engagement_id: f.engagementId, work_run_id: execution.fence.runId, generation: execution.fence.generation, status: "completed" })).rejects.toMatchObject({ code: "conflict" });
      expect((await f.store.getWorkRun(execution.fence.runId)).status).toBe("claimed");
      expect((await f.driver.get("SELECT status FROM attempts WHERE attempt_id=?", execution.fence.attemptId)).status).toBe("claimed");
      expect((await f.dispatch("eb.job.query", f.host, { engagementId: f.engagementId, jobId: job.jobId })).status).toBe("running");
      const result = { summary: "通过共享提交完成" };
      await f.dispatch("eb.job.commit", f.host, { engagementId: f.engagementId, requestId: uuidv7(), execution, result });
      expect((await f.store.getWorkRun(execution.fence.runId)).status).toBe("completed");
      expect((await f.store.get(execution.workItemId)).status).toBe("completed");
      expect((await f.dispatch("eb.job.query", f.host, { engagementId: f.engagementId, jobId: job.jobId })).result).toEqual(result);
    });
  }
});

test("行政会话不能借基础正文或历史能力绕过来源集合", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const job = await processingJob(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    await bindProcessingSession(f, execution);
    const host = createPrincipal("host", f.host.id, f.engagementId, ["content_read", "history_read"], undefined, "处理会话");
    const source = await uploadEbArtifact(f, "处理会话", "未批准的历史内容", host, { history_content_class: "execution_history" });
    const raw = { engagement_id: f.engagementId, session_id: "处理会话", content_ref: source.content_ref };
    await expect(f.dispatch("artifact.content.read", host, raw)).rejects.toMatchObject({ code: "authorization_error" });
    for (const operation of ["artifact.content.list", "artifact.session.output"]) await expect(f.dispatch(operation, host, { engagement_id: f.engagementId, session_id: "处理会话", include_content: true })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("artifact.history.read", host, raw)).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("artifact.search", host, { engagement_id: f.engagementId, session_id: "处理会话", query: "历史" })).rejects.toMatchObject({ code: "authorization_error" });
    await f.dispatch("work.transition", host, { engagement_id: f.engagementId, work_run_id: execution.fence.runId, generation: 1, status: "failed" });
    await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    await expect(f.dispatch("artifact.content.read", host, raw)).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("同主机的执行会话不能替换其他任务执行参数或自行领取权限", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await createEbScope(f);
    const source = await uploadEbArtifact(f, "授权正文", "只批准乙会话读取的正文");
    const a = await processingJob(f);
    const b = await processingJob(f, [source.content_ref]);
    const queued = await processingJob(f);
    const claim = (jobId: string) => f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId });
    const executionA = await claim(a.jobId);
    const executionB = await claim(b.jobId);
    const hostA = await bindProcessingSession(f, executionA, "会话甲");
    const hostB = await bindProcessingSession(f, executionB, "会话乙");
    const read = (execution: EbJobExecution) => ({ engagementId: f.engagementId, execution, sourceRef: source.content_ref });
    expect(Buffer.from((await f.dispatch("eb.processing.read", hostB, read(executionB))).data, "base64").toString()).toBe("只批准乙会话读取的正文");
    expect(Buffer.from((await f.dispatch("eb.processing.read", f.host, read(executionB))).data, "base64").toString()).toBe("只批准乙会话读取的正文");
    await expect(f.dispatch("eb.processing.read", hostA, read(executionA))).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.processing.read", hostA, read(executionB))).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.job.commit", hostA, { engagementId: f.engagementId, requestId: uuidv7(), execution: executionB, result: {} })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.job.query", hostA, { engagementId: f.engagementId, jobId: b.jobId })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.job.claim", hostA, { engagementId: f.engagementId, jobId: queued.jobId })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("work.claim", hostA, { engagement_id: f.engagementId, work_item_id: queued.workItemId, agent_id: "越权领取" })).rejects.toMatchObject({ code: "authorization_error" });
    expect((await f.dispatch("eb.job.query", hostA, { engagementId: f.engagementId, jobId: a.jobId })).status).toBe("running");
    await f.dispatch("eb.job.commit", hostA, { engagementId: f.engagementId, requestId: uuidv7(), execution: executionA, result: { summary: "甲完成" } });
    await f.dispatch("eb.job.commit", hostB, { engagementId: f.engagementId, requestId: uuidv7(), execution: executionB, result: { summary: "乙完成" } });
    expect((await claim(queued.jobId)).workItemId).toBe(queued.workItemId);
  });
});

test("持久发布最后一步再次检查处理期限并隔离过期输出", async () => {
  const { ArtifactContentStore } = await import("@taric/core");
  const { createHash } = await import("node:crypto");
  await withEbAuthority(async (f: Fixture) => {
    const expiry = Date.now() + 10000;
    const job = await processingJob(f, [], new Date(expiry).toISOString());
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    const host = await bindProcessingSession(f, execution);
    const artifacts = new ArtifactContentStore(f.contentRoot, f.store, { fault(point) { if (point === "before_catalog_commit") f.driver.now = async () => new Date(expiry + 1).toISOString(); } });
    await artifacts.initialize();
    const input = { engagement_id: f.engagementId, session_id: "处理会话" };
    const bytes = Buffer.from("期限内开始但最终发布时失效");
    const contentHash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const begun = await artifacts.begin({ ...input, payload_kind: "text", media_type: "text/plain" }, host.id);
    await artifacts.append({ ...input, upload_id: String(begun.upload_id), ordinal: 0, data: bytes.toString("base64"), chunk_hash: contentHash }, host.id);
    await expect(artifacts.commit({ ...input, upload_id: String(begun.upload_id), total_bytes: bytes.length, chunk_count: 1, content_hash: contentHash }, host.id)).rejects.toMatchObject({ code: "authorization_error" });
    expect(await f.store.artifactCatalogRows(input)).toHaveLength(0);
    await expect(f.dispatch("work.renew", host, { engagement_id: f.engagementId, work_run_id: execution.fence.runId, generation: 1 })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("artifact.store.begin", host, { ...input, payload_kind: "text", media_type: "text/plain" })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.job.commit", host, { engagementId: f.engagementId, requestId: uuidv7(), execution, result: {} })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("关闭项目拒绝新行政执行与已有执行续租", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const running = await processingJob(f);
    const queued = await processingJob(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: running.jobId });
    const engagement = await f.store.get(f.engagementId);
    await f.store.compareAndSet(f.engagementId, engagement.version, { status: "completed" }, "L2");
    await expect(f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: queued.jobId })).rejects.toMatchObject({ code: "conflict" });
    await expect(f.dispatch("work.renew", f.host, { engagement_id: f.engagementId, work_run_id: execution.fence.runId, generation: 1 })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("授权不能批准目标凭证或不存在的来源", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await createEbScope(f);
    const secret = await uploadEbArtifact(f, "授权正文", "目标凭证", f.host, { category: "task_credential" });
    const job = await processingJob(f);
    for (const sourceRefs of [[secret.content_ref], ["不存在的正文引用"]]) await expect(f.dispatch("eb.processing.authorize", f.operator, { ...job.request, requestId: uuidv7(), sourceRefs })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.job.enqueue", f.host, { ...job.enqueue, requestId: uuidv7(), input: { reportId: "与摘要不符" } })).rejects.toMatchObject({ code: "validation_error" });
  });
});

test("分派不接受清单之外的覆盖单元或失效范围", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const assignment = await createEbAssignment(f);
    const extra = await f.dispatch("coverage.record", f.host, { engagement_id: f.engagementId, resource_ref: assignment.cell.resource_ref, scope_revision_ref: assignment.request.scopeRevision, policy_digest: assignment.scopeRevision.policy_digest, test_category: "清单外分类", conditions: [], status: "not_tested", limitations: [], expected_version: 0, idempotency_key: uuidv7() });
    const request = { ...assignment.request, expectedRevision: assignment.revision, requestId: uuidv7() };
    await expect(f.dispatch("eb.assignment.create", f.host, { ...request, taskManifest: { ...request.taskManifest, coverageCellRefs: [extra.id] } })).rejects.toMatchObject({ code: "stale_version" });
    await expect(f.dispatch("eb.assignment.create", f.host, { ...request, taskManifest: { ...request.taskManifest, coverageCellRefs: [uuidv7()] } })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.assignment.create", f.host, { ...request, taskManifest: { ...request.taskManifest, scopeRevision: request.scopeRevision } })).rejects.toMatchObject({ code: "validation_error" });
    await advanceClock(f, 3600001);
    await expect(f.dispatch("eb.assignment.create", f.host, { ...request, deadlineAt: new Date(Date.now() + 7200000).toISOString() })).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("完整执行栅栏拒绝错 Attempt、owner、epoch、输入和任务绑定", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const job = await processingJob(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    for (const fence of [{ ...execution.fence, attemptId: uuidv7() }, { ...execution.fence, generation: 2 }, { ...execution.fence, managerEpoch: 0 }, { ...execution.fence, owner: "其他主机" }]) {
      await expect(f.dispatch("eb.job.commit", f.host, { engagementId: f.engagementId, requestId: uuidv7(), execution: { ...execution, fence }, result: {} })).rejects.toBeDefined();
    }
    await expect(f.dispatch("eb.job.commit", f.host, { engagementId: f.engagementId, requestId: uuidv7(), execution: { ...execution, workItemId: uuidv7() }, result: {} })).rejects.toMatchObject({ code: "stale_version" });
    await f.driver.run("UPDATE eb_jobs SET input_body=? WHERE job_id=?", JSON.stringify({ reportId: "存储中的变更输入" }), job.jobId);
    await expect(f.dispatch("eb.job.commit", f.host, { engagementId: f.engagementId, requestId: uuidv7(), execution, result: {} })).rejects.toMatchObject({ code: "stale_version" });
    expect((await f.store.getWorkRun(execution.fence.runId)).status).toBe("claimed");
  });
});

test("续租不能跳过当前 Attempt 绑定核验", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const job = await processingJob(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    const run = await f.store.getWorkRun(execution.fence.runId);
    await f.driver.run("UPDATE work_runs SET body=? WHERE run_id=?", JSON.stringify({ ...run, attempt_ref: uuidv7() }), execution.fence.runId);
    await expect(f.dispatch("work.renew", f.host, { engagement_id: f.engagementId, work_run_id: execution.fence.runId, generation: 1 })).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("Solver 的旧 epoch 不能继续记录目标动作", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const assignment = await createEbAssignment(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
    const actionId = uuidv7();
    await f.store.recordActionIntent({ action_id: actionId, run_id: execution.fence.runId, generation: 1, mode: "host_hitl", target: "http://127.0.0.1/", method: "GET", host_id: f.host.id, status: "recommended" });
    await f.dispatch("eb.authority.activate", f.host, f.activation({ requestId: uuidv7(), expectedRevision: assignment.revision, recoveryIncarnation: "恢复二" }));
    await expect(f.dispatch("action.host-decision", f.host, { engagement_id: f.engagementId, action_id: actionId, work_run_id: execution.fence.runId, generation: 1, status: "authorized", host_decision_ref: "人工批准", mode: "host_hitl" })).rejects.toBeDefined();
  });
});

test("Solver 检查点保留完整合同并拒绝旧 Manager epoch", async () => {
  for (const staleEpoch of [false, true]) {
    await withEbAuthority(async (f: Fixture) => {
      const assignment = await createEbAssignment(f);
      const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
      const run = await f.store.getWorkRun(execution.fence.runId);
      const checkpoint = {
        work_item_ref: run.work_item_id, work_run_ref: run.run_id, attempt_ref: run.attempt_ref,
        generation: run.generation, scope_revision_ref: run.scope_revision_ref, policy_digest: run.policy_digest,
        target_version: run.target_version, work_item_version: run.work_item_version,
        scope_ref: run.scope_ref, scope_version: run.scope_version, owner: run.owner, lease_expires_at: run.lease_expires_at,
        source_read_seq: run.read_seq, completed_steps: ["记录可见进度"], next_steps: ["核对证据"],
        observation_refs: [], evidence_refs: [], negative_results: [], unresolved_work: [], host_decision_refs: [],
        external_action_state: "none", budget: { actions: 0 }, draft_refs: [], handoff_refs: [], action_refs: [], tool_result_refs: [],
        context_manifest: { context_snapshot_id: uuidv7(), read_seq: run.read_seq, builder_version: "测试一" },
      };
      if (staleEpoch) {
        await f.dispatch("eb.authority.activate", f.host, f.activation({ requestId: uuidv7(), expectedRevision: assignment.revision, recoveryIncarnation: "恢复二" }));
        await expect(f.store.commitCheckpoint(execution.fence.runId, execution.fence.generation, f.host.id, checkpoint)).rejects.toMatchObject({ code: "stale_version" });
        expect(await f.driver.all("SELECT checkpoint_id FROM checkpoints WHERE run_id=?", execution.fence.runId)).toHaveLength(0);
        expect((await f.store.getWorkRun(execution.fence.runId)).status).toBe("claimed");
      } else {
        await f.store.commitCheckpoint(execution.fence.runId, execution.fence.generation, f.host.id, checkpoint);
        expect((await f.store.getWorkRun(execution.fence.runId)).status).toBe("checkpointed");
      }
    });
  }
});

for (const status of ["failed", "cancelled"] as const) {
  test(`处理授权过期后仍可凭有效租约${status === "failed" ? "报告失败" : "取消执行"}但不能提交业务结果`, async () => {
    await withEbAuthority(async (f: Fixture) => {
      const job = await processingJob(f, [], new Date(Date.now() + 10000).toISOString());
      const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
      const host = await bindProcessingSession(f, execution);
      await advanceClock(f, 10001);
      const transition = { engagement_id: f.engagementId, work_run_id: execution.fence.runId, generation: 1 };
      await expect(f.dispatch("work.transition", host, { ...transition, status: "completed" })).rejects.toMatchObject({ code: "authorization_error" });
      await expect(f.dispatch("artifact.store.begin", host, { engagement_id: f.engagementId, session_id: "处理会话", payload_kind: "text", media_type: "text/plain" })).rejects.toMatchObject({ code: "authorization_error" });
      expect((await f.dispatch("work.transition", host, { ...transition, status })).status).toBe(status);
      await expect(f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId })).rejects.toMatchObject({ code: "authorization_error" });
    });
  });
}
