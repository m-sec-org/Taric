import { test, expect } from "bun:test";
import { uuidv7, createPrincipal, compileSchema } from "../../core/dist/index.js";
import { coreSchema } from "@taric/schemas";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validatePhysicalObservation } from "../../core/dist/ez-buddy/effects.js";
// @ts-expect-error 测试夹具由工作区构建后的真实公开模块提供。
import { withEbAuthority, prepareEbReport, expireExecution, physicalProof, signEbPhysical, currentEbManager, prepareEbSpool, claimEbStop, ackEbEffect, ingestEbSpool, signEbSpool, enqueueEbJob, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";

test("过期执行可凭可信物理回执收敛但旧主机不能继续写入", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f);
    await expireExecution(f);
    const target = { ...await currentEbManager(f), fence: a.execution.fence, runId: a.execution.fence.runId, effectId: "测试停止意图", kind: "stop" };
    await f.dispatch("eb.effect.request", f.host, { ...target, requestId: "请求停止", mode: "ensure", physicalIdentity: { state: "unbound" } });
    const claim = await f.dispatch("eb.effect.claim", f.host, { ...target, requestId: "领取停止" });
    const request = signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(f), requestId: "旧执行收敛", fence: a.execution.fence, effectId: target.effectId, claimRef: claim.claimRef, observation: await physicalProof(f), outcome: "cancelled" });
    const result = await f.dispatch("eb.execution.reconcile", f.host, request);
    expect(result).toMatchObject({ executionTerminal: true, launchAllowed: false });
    expect(await f.driver.all("SELECT * FROM attempts WHERE run_id=?", a.execution.fence.runId)).toHaveLength(1);
    await expect(f.dispatch("eb.report.accept", a.host, a.acceptRequest)).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("恢复上传操作必须存在且不接受未签名的旧来源", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f);
    await expect(f.dispatch("eb.recovery.ingest", f.host, { ...await currentEbManager(f), requestId: "非法恢复上传", spoolProof: {}, entryId: "正文", path: "正文" })).rejects.toMatchObject({ code: "validation_error" });
  });
});

 test("恢复上传保存受限会话里的真实明文字节", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f);
    const spool = await prepareEbSpool(f, a);
    const result = await f.dispatch("eb.recovery.ingest", f.host, { ...spool.manager, requestId: "恢复正文", spoolProof: spool.proof, entryId: "正文", path: "正文" });
    expect(result).toMatchObject({ recoverySessionId: spool.sessionId, entryId: "正文", byteHash: spool.proof.entries[1].byteHash, byteLength: a.bytes.length });
  });
});

test("带受信 transport session 的主机仍可写入派生恢复会话", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f);
    const spool = await prepareEbSpool(f, a);
    const transportHost = createPrincipal("host", f.host.id, f.engagementId, ["content_read"], undefined, "稳定传输会话");
    await f.dispatch("artifact.session.bind", transportHost, { engagement_id: f.engagementId, session_id: "稳定传输会话", root: join(f.contentRoot, "稳定传输会话"), mode: "host-session" });
    const request = { ...spool.manager, requestId: "传输恢复正文", spoolProof: spool.proof, entryId: "正文", path: "正文" };
    const result = await f.dispatch("eb.recovery.ingest", transportHost, request);
    expect(result).toMatchObject({ recoverySessionId: spool.sessionId, entryId: "正文" });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.recovery.ingest", transportHost, request)).toEqual(result);
  });
});

test("物理观察状态严格绑定启动身份和退出树状态", () => {
  const identity = { state: "bound" as const, hostId: "主机", bootId: "启动", supervisorIncarnation: "监管", workerId: "工作者", containerId: "容器", processStartIdentity: "进程启动" };
  const base = { identity, outcome: "exited" as const, treeExited: true, channelsClosed: true, ownedJobsReconciled: true, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: null };
  expect(() => validatePhysicalObservation({ ...base, outcome: "never_started", identity: { ...identity, processStartIdentity: "错误启动" } })).toThrow();
  expect(() => validatePhysicalObservation({ ...base, outcome: "exited", identity: { ...identity, processStartIdentity: null } })).toThrow();
  expect(() => validatePhysicalObservation({ ...base, outcome: "running", treeExited: true })).toThrow();
  expect(() => validatePhysicalObservation({ ...base, outcome: "never_started", identity: { ...identity, processStartIdentity: null } })).not.toThrow();
});

test("真实双连接竞争领取只有一方成功且领取后冷重开保留原回执", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f), manager = await currentEbManager(f);
    const launch = await f.driver.get("SELECT effect_id FROM eb_runtime_effects WHERE run_id=? AND kind='launch'", a.execution.fence.runId);
    const request = { ...manager, effectId: launch.effect_id, runId: a.execution.fence.runId, kind: "launch", fence: a.execution.fence, requestId: uuidv7() };
    const other = await f.secondConnection();
    const results = await Promise.allSettled([f.dispatch("eb.effect.claim", f.host, request), other.dispatch("eb.effect.claim", f.host, { ...request, requestId: uuidv7() })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const row = await f.driver.get("SELECT * FROM eb_runtime_effects WHERE effect_id=?", launch.effect_id);
    await f.closeAndReopen();
    expect((await f.driver.get("SELECT * FROM eb_runtime_effects WHERE effect_id=?", launch.effect_id)).claim_ref).toBe(row.claim_ref);
    await expect(f.dispatch("eb.effect.claim", f.host, { ...request, requestId: uuidv7() })).rejects.toMatchObject({ code: "conflict" });
    f.setClock(new Date(Date.parse(row.claim_expires_at) + 1).toISOString());
    const next = await f.dispatch("eb.effect.claim", f.host, { ...request, requestId: uuidv7() });
    expect(next.claimRef).not.toBe(row.claim_ref);
    const oldAck = signEbPhysical("eb.effect.ack", { ...request, requestId: uuidv7(), claimRef: row.claim_ref, physicalIdentity: { state: "unbound" }, status: "unknown", proof: await physicalProof(f, { state: "unbound" }, "unknown") });
    await expect(f.dispatch("eb.effect.ack", f.host, oldAck)).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("清理确认丢失后原请求跨冷重开和时效仍返回原事实", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f), stop = await claimEbStop(f, a);
    const ack = await ackEbEffect(f, stop.target, stop.claim);
    await f.closeAndReopen();
    f.setClock(new Date(Date.parse(stop.claim.claimExpiresAt) + 60000).toISOString());
    expect(await f.dispatch("eb.effect.ack", f.host, ack.request)).toEqual(ack.result);
    const request = signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(f), requestId: uuidv7(), fence: a.execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(f), outcome: "cancelled" });
    expect(await f.dispatch("eb.execution.reconcile", f.host, request)).toMatchObject({ executionTerminal: true, runStatus: "cancelled", launchAllowed: false });
    await expect(f.dispatch("eb.effect.ack", f.host, { ...ack.request, status: "unknown" })).rejects.toMatchObject({ code: "idempotency_conflict" });
  });
});

test("未知物理观察与失败停止均保留未清理事实和接管门", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f);
    await expireExecution(f);
    const stop = await claimEbStop(f, a);
    const proof = await physicalProof(f, { state: "unbound" }, "unknown");
    const unknown = await ackEbEffect(f, stop.target, stop.claim, { state: "unbound" }, "unknown", { status: "unknown", proof });
    expect(unknown.result.status).toBe("unknown");
    await expect(f.store.reclaimWorkRun(a.execution.fence.runId, f.host.id, "新工作者")).rejects.toMatchObject({ code: "conflict" });
    const claim = await f.dispatch("eb.effect.claim", f.host, { ...stop.target, requestId: uuidv7() });
    await ackEbEffect(f, stop.target, claim, { state: "unbound" }, "unknown", { status: "failed", proof: await physicalProof(f, { state: "unbound" }, "unknown") });
    await expect(f.store.reclaimWorkRun(a.execution.fence.runId, f.host.id, "新工作者")).rejects.toMatchObject({ code: "conflict" });
    expect(await f.driver.all("SELECT * FROM attempts WHERE run_id=?", a.execution.fence.runId)).toHaveLength(1);
  });
});

test("持久合法清理后原非终态执行可接管一次并生成独立新启动意图", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f);
    await expireExecution(f);
    await expect(f.store.reclaimWorkRun(a.execution.fence.runId, f.host.id, "接管者")).rejects.toMatchObject({ code: "conflict" });
    const stop = await claimEbStop(f, a);
    const forged = signEbPhysical("eb.effect.ack", { ...stop.target, requestId: uuidv7(), claimRef: stop.claim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied", proof: await physicalProof(f) });
    forged.proof.signature = "0".repeat(64);
    await expect(f.dispatch("eb.effect.ack", f.host, forged)).rejects.toMatchObject({ code: "invalid_receipt" });
    await expect(f.store.reclaimWorkRun(a.execution.fence.runId, f.host.id, "接管者")).rejects.toMatchObject({ code: "conflict" });
    await ackEbEffect(f, stop.target, stop.claim);
    await f.closeAndReopen();
    const next = await f.store.reclaimWorkRun(a.execution.fence.runId, f.host.id, "接管者");
    expect(next.run_id).toBe(a.execution.fence.runId);
    expect(next.generation).toBe(2);
    expect(next.attempt_ref).not.toBe(a.execution.fence.attemptId);
    expect(await f.driver.all("SELECT * FROM eb_runtime_effects WHERE run_id=? AND kind='launch'", next.run_id)).toHaveLength(2);
    await expect(f.dispatch("eb.report.accept", a.host, a.acceptRequest)).rejects.toMatchObject({ code: "stale_version" });
    const oldReconcile = signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(f), requestId: uuidv7(), fence: a.execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(f), outcome: "cancelled" });
    await expect(f.dispatch("eb.execution.reconcile", f.host, oldReconcile)).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("最终报告逻辑完成后的停止仍可确认且保留原报告与完成状态", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f);
    const accepted = await f.dispatch("eb.report.accept", a.host, a.acceptRequest);
    const stop = await claimEbStop(f, a, accepted.stopEffectId);
    await ackEbEffect(f, stop.target, stop.claim);
    const reconcile = signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(f), requestId: uuidv7(), fence: a.execution.fence, effectId: accepted.stopEffectId, claimRef: stop.claim.claimRef, observation: await physicalProof(f), outcome: "cancelled" });
    expect(await f.dispatch("eb.execution.reconcile", f.host, reconcile)).toMatchObject({ runStatus: "completed" });
    expect(await f.dispatch("eb.report.query", f.host, { engagementId: f.engagementId, requestId: a.acceptRequest.requestId })).toEqual(accepted);
    expect((await f.dispatch("eb.job.query", f.host, { engagementId: f.engagementId, jobId: a.jobId })).status).toBe("completed");
  });
});

test("行政任务共用启动意图仍必须有真实完整盘点才允许清理和接管", async () => {
  await withEbAuthority(async (f: any) => {
    const job = await enqueueEbJob(f, "review", { source: "固定来源" });
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    const a = { execution };
    await expireExecution(f);
    await expect(f.store.reclaimWorkRun(execution.fence.runId, f.host.id, "接管者")).rejects.toMatchObject({ code: "conflict" });
    const stop = await claimEbStop(f, a);
    const row = await f.driver.get("SELECT assignment_id FROM eb_runtime_effects WHERE effect_id=?", stop.target.effectId);
    expect(row.assignment_id).toBeNull();
    const launches = await f.driver.all("SELECT * FROM eb_runtime_effects WHERE run_id=? AND kind='launch'", execution.fence.runId);
    expect(launches).toHaveLength(1);
    expect(JSON.parse(launches[0].identity_body)).toEqual({ state: "unbound" });
    const badProof = await physicalProof(f); badProof.observation.inventoryDigest = null;
    const bad = signEbPhysical("eb.effect.ack", { ...stop.target, requestId: uuidv7(), claimRef: stop.claim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied", proof: badProof });
    await expect(f.dispatch("eb.effect.ack", f.host, bad)).rejects.toMatchObject({ code: "invalid_receipt" });
    await ackEbEffect(f, stop.target, stop.claim);
    expect((await f.store.reclaimWorkRun(execution.fence.runId, f.host.id, "接管者")).generation).toBe(2);
  });
});

test("恢复提交必须核验全部原文字节且最终报告回执不因新会话变化", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f, { bytes: Buffer.from([0,255,...Buffer.from("原始报告\r\ne\u0301")]) });
    const spool = await prepareEbSpool(f, a, { historyBytes: "历史正文尾段。".repeat(8000) });
    const accepted = await f.dispatch("eb.report.accept", a.host, a.acceptRequest);
    const requestHash = (await f.driver.get("SELECT request_hash FROM eb_authority_requests WHERE request_id=?", a.acceptRequest.requestId)).request_hash;
    await expireExecution(f);
    const commit = await ingestEbSpool(f, spool);
    await f.closeAndReopen();
    const result = await f.dispatch("eb.recovery.commit", f.host, commit);
    expect(result).toMatchObject({ disposition: "already_accepted", reportReceipt: accepted });
    expect((await f.driver.get("SELECT request_hash FROM eb_authority_requests WHERE request_id=?", a.acceptRequest.requestId)).request_hash).toBe(requestHash);
    expect(await f.driver.all("SELECT * FROM eb_recovery_entries WHERE delivery_id=?", spool.proof.deliveryId)).toHaveLength(commit.entries.length);
    f.setClock(new Date(Date.parse(await f.driver.now()) + 86400000).toISOString());
    expect(await f.dispatch("eb.recovery.commit", f.host, commit)).toEqual(result);
    expect(await f.driver.all("SELECT * FROM eb_reports WHERE assignment_id=?", a.assignmentId)).toHaveLength(1);
  });
});

test("未受理原报告在激活推进后专用恢复原子接受且旧普通写权仍失效", async () => {
  await withEbAuthority(async (f: any) => {
    const a = await prepareEbReport(f), spool = await prepareEbSpool(f, a);
    await f.dispatch("eb.authority.activate", f.host, f.activation({ requestId: uuidv7(), expectedRevision: a.revision, recoveryIncarnation: "恢复二", supervisorIncarnation: "新监管" }));
    const binding = { engagementId: f.engagementId, hostId: f.host.id, managerEpoch: 2, recoveryIncarnation: "恢复二" };
    const suffix = (await import("../../core/dist/index.js")).digest(binding).slice(7);
    const { mkdir, copyFile } = await import("node:fs/promises");
    const root = join(f.contentRoot,".ez-buddy-recovery",suffix); await mkdir(root,{ recursive:true,mode:0o700 });
    for (const payload of spool.payloads) await copyFile(join(spool.root,payload.entryId),join(root,payload.entryId));
    await expireExecution(f);
    const commit = await ingestEbSpool(f, spool);
    const result = await f.dispatch("eb.recovery.commit", f.host, commit);
    expect(result.disposition).toBe("report_accepted");
    expect(result.reportReceipt.status).toBe("REPORT_ACCEPTED");
    expect(await f.driver.get("SELECT status,active_run_ref FROM eb_jobs WHERE job_id=?", a.execution.jobId)).toEqual({ status: "completed", active_run_ref: null });
    expect(await f.driver.all("SELECT * FROM attempts WHERE run_id=?", a.execution.fence.runId)).toHaveLength(1);
    await expect(f.dispatch("eb.report.accept", a.host, { ...a.acceptRequest, fence: { ...a.execution.fence, managerEpoch: 2 } })).rejects.toMatchObject({ code: "stale_version" });
    await expect(uploadEbArtifact(f,a.sessionId,"旧身份输出",a.host)).rejects.toBeDefined();
  });
});
