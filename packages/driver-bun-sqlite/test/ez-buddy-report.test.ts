import { expect, test } from "bun:test";
import { withEbAuthority, prepareEbReport } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];

for (const submissionKind of ["final", "incremental"]) {
  test(`${submissionKind === "final" ? "最终" : "增量"}报告事务中断不能留下报告、审核或停止意图`, async () => {
    await withEbAuthority(async (f: Fixture) => {
      const a = await prepareEbReport(f, { submissionKind });
      a.injectFailure("report.after-insert");
      await expect(f.dispatch("eb.report.accept", a.host, a.acceptRequest)).rejects.toMatchObject({ code: "internal_error" });
      expect(await a.queryAssignment()).toMatchObject({ phase: "executing", reportCount: 0, reviewCaseCount: 0, stopEffectCount: 0 });
      expect((await f.store.getWorkRun(a.execution.fence.runId)).status).toBe("claimed");
    });
  });

  test(`${submissionKind === "final" ? "最终" : "增量"}报告在真实正文与不完整覆盖下原子受理`, async () => {
    await withEbAuthority(async (f: Fixture) => {
      const a = await prepareEbReport(f, { submissionKind });
      const accepted = await f.dispatch("eb.report.accept", a.host, a.acceptRequest);
      expect(accepted).toMatchObject({ status: "REPORT_ACCEPTED", reportRevision: 1, phase: submissionKind === "final" ? "awaiting_evidence" : "executing" });
      expect(accepted.reviewCaseId === null).toBe(submissionKind === "incremental");
      expect(accepted.stopEffectId === null).toBe(submissionKind === "incremental");
      expect(await a.queryAssignment()).toMatchObject({ phase: accepted.phase, revision: a.revision + 1, activeRunRef: submissionKind === "final" ? null : a.execution.fence.runId, reportCount: 1, reviewCaseCount: submissionKind === "final" ? 1 : 0, stopEffectCount: submissionKind === "final" ? 1 : 0 });
      expect((await f.store.getWorkRun(a.execution.fence.runId)).status).toBe(submissionKind === "final" ? "completed" : "claimed");
    });
  });
}

import { createPrincipal, uuidv7, compileSchema } from "@taric/core";
import { coreSchema } from "@taric/schemas";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ebDigest, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";

const revise = (a: any, patch: Record<string, unknown>) => {
  const request = { ...a.acceptRequest, ...patch };
  const { payloadHash: _hash, reportArtifactRef: _ref, ...content } = request;
  return { ...request, payloadHash: ebDigest({ ...content, reportBytesBase64: a.bytes.toString("base64") }) };
};

test("同报告系列增量后最终提交保留两个版本并只建立一个审核父记录", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f, { submissionKind: "incremental" });
    const first = await f.dispatch("eb.report.accept", a.host, a.acceptRequest);
    const final = revise(a, { requestId: uuidv7(), expectedRevision: a.revision + 1, submissionKind: "final", checklistResults: [] });
    const second = await f.dispatch("eb.report.accept", a.host, final);
    expect(first.reportRevision).toBe(1);
    expect(second).toMatchObject({ reportRevision: 2, phase: "awaiting_evidence" });
    expect(await a.queryAssignment()).toMatchObject({ reportCount: 2, reviewCaseCount: 1, stopEffectCount: 1 });
    expect(await f.dispatch("eb.report.query", a.host, { engagementId: f.engagementId, requestId: a.acceptRequest.requestId })).toEqual(first);
    const rows = await f.driver.all("SELECT report_id,report_revision FROM eb_reports WHERE assignment_id=? ORDER BY report_revision", a.assignmentId);
    expect(rows).toEqual([{ report_id: a.acceptRequest.reportId, report_revision: 1 }, { report_id: a.acceptRequest.reportId, report_revision: 2 }]);
    const assembly = await f.driver.get("SELECT body FROM eb_evidence_assemblies WHERE report_id=?", a.acceptRequest.reportId);
    expect(JSON.parse(assembly.body)).toMatchObject({ missingChecklistItems: ["criterion:1"], historyStatus: "pending", evidenceDeclarations: [{ ref: "尚未归档的声明", hash: null, status: "pending", trust: "untrusted" }] });
    expect((await a.queryAssignment()).reviewCases).toEqual([{ reviewCaseId: second.reviewCaseId, reportId: a.acceptRequest.reportId, reportRevision: 2, phase: "awaiting_evidence", evidenceAssemblyId: expect.any(String) }]);
    expect(await f.driver.all("SELECT * FROM eb_jobs WHERE kind='review'")).toHaveLength(0);
  });
});

test("报告提交丢回执后冷重开仍返回唯一原结果且换精确引用不能重用请求号", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    const twin = await uploadEbArtifact(f, a.sessionId, a.bytes, a.host);
    const first = await f.dispatch("eb.report.accept", a.host, a.acceptRequest);
    await f.closeAndReopen();
    f.driver.now = async () => "2099-01-01T00:00:00.000Z";
    expect(await f.dispatch("eb.report.query", a.host, { engagementId: f.engagementId, requestId: a.acceptRequest.requestId })).toEqual(first);
    expect(await f.dispatch("eb.report.accept", a.host, a.acceptRequest)).toEqual(first);
    await expect(f.dispatch("eb.report.accept", a.host, { ...a.acceptRequest, reportArtifactRef: twin.content_ref })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(f.dispatch("eb.report.accept", a.host, { ...a.acceptRequest, payloadHash: `sha256:${"f".repeat(64)}` })).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(await a.queryAssignment()).toMatchObject({ reportCount: 1, reviewCaseCount: 1, stopEffectCount: 1 });
    const effect = await f.driver.get("SELECT * FROM eb_runtime_effects WHERE effect_id=?", first.stopEffectId);
    expect(effect.status).toBe("requested");
    expect(JSON.parse(effect.identity_body)).toEqual({ state: "unbound" });
  });
});

test("两个真实连接并发同请求只能生成一份报告审核和停止意图", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    const other = await f.secondConnection();
    const results = await Promise.all([f.dispatch("eb.report.accept", a.host, a.acceptRequest), other.dispatch("eb.report.accept", a.host, a.acceptRequest)]);
    expect(results[1]).toEqual(results[0]);
    expect(await a.queryAssignment()).toMatchObject({ reportCount: 1, reviewCaseCount: 1, stopEffectCount: 1 });
    expect(await f.driver.all("SELECT * FROM eb_job_results WHERE job_id=?", a.jobId)).toHaveLength(1);
  });
});

test("不同请求争夺同分派修订只有一个成功且重试后版本连续", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f, { submissionKind: "incremental" });
    const second = revise(a, { requestId: uuidv7() });
    const other = await f.secondConnection();
    const results = await Promise.allSettled([f.dispatch("eb.report.accept", a.host, a.acceptRequest), other.dispatch("eb.report.accept", a.host, second)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const next = revise(a, { requestId: uuidv7(), expectedRevision: a.revision + 1 });
    expect(await f.dispatch("eb.report.accept", a.host, next)).toMatchObject({ reportRevision: 2 });
    expect((await a.queryAssignment()).reportCount).toBe(2);
  });
});

test("最终受理结束逻辑执行但停止仍待物理证明且旧身份不能继续写", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    const begun = await f.dispatch("artifact.store.begin", a.host, { engagement_id: f.engagementId, session_id: a.sessionId, payload_kind: "text", media_type: "text/plain" });
    const accepted = await f.dispatch("eb.report.accept", a.host, a.acceptRequest);
    expect((await f.dispatch("eb.job.query", a.host, { engagementId: f.engagementId, jobId: a.jobId })).status).toBe("completed");
    const attempt = await f.driver.get("SELECT status FROM attempts WHERE attempt_id=?", a.execution.fence.attemptId);
    expect(attempt.status).toBe("completed");
    await expect(f.dispatch("work.renew", a.host, { engagement_id: f.engagementId, work_run_id: a.execution.fence.runId, generation: a.execution.fence.generation })).rejects.toBeDefined();
    await expect(uploadEbArtifact(f, a.sessionId, "迟到输出", a.host)).rejects.toBeDefined();
    const chunk = Buffer.from("迟到输出");
    await expect(f.dispatch("artifact.store.append", a.host, { engagement_id: f.engagementId, session_id: a.sessionId, upload_id: begun.upload_id, ordinal: 0, data: chunk.toString("base64"), chunk_hash: `sha256:${createHash("sha256").update(chunk).digest("hex")}` })).rejects.toBeDefined();
    await expect(f.dispatch("eb.report.accept", a.host, revise(a, { requestId: uuidv7(), expectedRevision: a.revision + 1 }))).rejects.toMatchObject({ code: "stale_version" });
    expect((await f.driver.get("SELECT status FROM eb_runtime_effects WHERE effect_id=?", accepted.stopEffectId)).status).toBe("requested");
  });
});

test("失败事务留下的真实 Artifact 不算已受理且所有领域写入一起回滚", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    await f.driver.exec("CREATE TRIGGER eb_report_audit_failure BEFORE INSERT ON events WHEN NEW.event_type='eb.report.accept' BEGIN SELECT RAISE(ABORT,'报告审计故障'); END");
    await expect(f.dispatch("eb.report.accept", a.host, a.acceptRequest)).rejects.toMatchObject({ code: "internal_error" });
    await f.closeAndReopen();
    expect(await a.queryAssignment()).toMatchObject({ phase: "executing", reportCount: 0, reviewCaseCount: 0, stopEffectCount: 0 });
    expect(await f.driver.all("SELECT * FROM eb_evidence_assemblies")).toHaveLength(0);
    expect(await f.driver.all("SELECT * FROM eb_job_results")).toHaveLength(0);
    expect((await f.store.getWorkRun(a.execution.fence.runId)).status).toBe("claimed");
    await expect(f.dispatch("eb.report.query", a.host, { engagementId: f.engagementId, requestId: a.acceptRequest.requestId })).rejects.toMatchObject({ code: "authorization_error" });
    expect(await f.store.artifactCatalogRow(f.engagementId, a.sessionId, a.artifact.content_ref)).toBeDefined();
    await f.driver.exec("DROP TRIGGER eb_report_audit_failure");
    expect(await f.dispatch("eb.report.accept", a.host, a.acceptRequest)).toMatchObject({ reportRevision: 1 });
  });
});

test("内容摘要在上传前确定且完整精确字节含组合字符和换行均参与校验", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f, { bytes: Buffer.from([0, 255, ...Buffer.from("e\u0301\r\n报告")]), chunkBytes: 3 });
    expect(a.artifact.chunk_count).toBeGreaterThan(1);
    expect(a.acceptRequest.payloadHash).toBe(ebDigest(a.content));
    expect(a.acceptRequest.payloadHash).not.toBe(a.artifact.content_hash);
    expect(a.acceptRequest.payloadHash).not.toBe(ebDigest(a.acceptRequest));
    await f.closeAndReopen();
    expect(await f.dispatch("eb.report.accept", a.host, a.acceptRequest)).toMatchObject({ status: "REPORT_ACCEPTED" });
    const events = await f.driver.all("SELECT payload FROM events WHERE event_type='eb.report.accept'");
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0].payload)).toMatchObject({ engagement_id: f.engagementId, work_item_id: a.execution.workItemId, work_run_id: a.execution.fence.runId, attempt_id: a.execution.fence.attemptId, input_hash: a.acceptRequest.payloadHash, report_artifact_ref: a.artifact.content_ref });
    expect(events[0].payload).not.toContain(a.content.reportBytesBase64);
  });
});

test("后续分块损坏不能用首块或目录元数据冒充完整报告", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f, { bytes: "第一块完整，第二块被改写", chunkBytes: 6 });
    const row = await f.store.artifactCatalogRow(f.engagementId, a.sessionId, a.artifact.content_ref);
    const manifest = JSON.parse(await readFile(join(f.contentRoot, a.sessionId, row.manifest_path), "utf8"));
    await writeFile(join(f.contentRoot, a.sessionId, manifest.chunks[1].path), "被改写");
    await f.closeAndReopen();
    await expect(f.dispatch("eb.report.accept", a.host, a.acceptRequest)).rejects.toBeDefined();
    expect(await a.queryAssignment()).toMatchObject({ reportCount: 0, reviewCaseCount: 0, stopEffectCount: 0 });
  });
});

test("完整栅栏和检查项历史字段变化不能复用已锁内容摘要", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    const patches = [
      ...["workItemId", "runId", "attemptId"].map((key) => ({ fence: { ...a.acceptRequest.fence, [key]: uuidv7() } })),
      { fence: { ...a.acceptRequest.fence, owner: "其他主机" } },
      { fence: { ...a.acceptRequest.fence, generation: 2 } },
      { fence: { ...a.acceptRequest.fence, managerEpoch: 2 } },
      { checklistResults: [{ ...a.acceptRequest.checklistResults[0], conclusion: "篡改结论" }] },
      { historyWatermark: { ...a.acceptRequest.historyWatermark, throughSequence: 4 } },
      { evidenceRefs: [] },
      { expectedRevision: a.revision + 1 },
      { requestId: uuidv7() }, { reportId: uuidv7() }, { assignmentId: uuidv7() },
      { submissionKind: "incremental" }, { engagementId: uuidv7() },
    ];
    for (const patch of patches) await expect(f.dispatch("eb.report.accept", a.host, { ...a.acceptRequest, ...patch })).rejects.toBeDefined();
    const altered = await uploadEbArtifact(f, a.sessionId, "与锁定内容不同的真实正文", a.host);
    await expect(f.dispatch("eb.report.accept", a.host, { ...a.acceptRequest, reportArtifactRef: altered.content_ref })).rejects.toMatchObject({ code: "validation_error" });
    expect((await a.queryAssignment()).reportCount).toBe(0);
  });
});

test("封闭嵌套合同拒绝未知字段类型转换重复检查项和非法水位", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    const patches = [
      { host: "伪造主机" }, { expectedRevision: String(a.revision) }, { payloadHash: a.acceptRequest.payloadHash.slice(7) },
      { fence: { ...a.acceptRequest.fence, capability: "host" } },
      { checklistResults: [{ ...a.acceptRequest.checklistResults[0], role: "reviewer" }] },
      { checklistResults: [a.acceptRequest.checklistResults[0], a.acceptRequest.checklistResults[0]] },
      { checklistResults: [{ ...a.acceptRequest.checklistResults[0], itemId: "criterion:2" }] },
      { checklistResults: [{ ...a.acceptRequest.checklistResults[0], evidenceRefs: ["未声明"] }] },
      { evidenceRefs: [...a.acceptRequest.evidenceRefs, ...a.acceptRequest.evidenceRefs] },
      { evidenceRefs: [{ ref: "声明", hash: "不规范摘要" }] },
      ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3"].map((throughSequence) => ({ historyWatermark: { ...a.acceptRequest.historyWatermark, throughSequence } })),
      { historyWatermark: { ...a.acceptRequest.historyWatermark, branchId: "其他分支" } },
      { historyWatermark: { ...a.acceptRequest.historyWatermark, sessionId: "授权正文" } },
      { historyWatermark: { ...a.acceptRequest.historyWatermark, complete: true } },
    ];
    for (const patch of patches) await expect(f.dispatch("eb.report.accept", a.host, Object.hasOwn(patch, "payloadHash") ? { ...a.acceptRequest, ...patch } : revise(a, patch))).rejects.toBeDefined();
    expect((await a.queryAssignment()).reportCount).toBe(0);
  });
});

test("报告系列首次归属不能挪给同项目另一分派", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f, { submissionKind: "incremental" });
    await f.dispatch("eb.report.accept", a.host, a.acceptRequest);
    const control = await f.driver.get("SELECT revision FROM eb_engagement_control WHERE engagement_id=?", f.engagementId);
    const assignment = await f.dispatch("eb.assignment.create", f.host, { ...a.request, requestId: uuidv7(), expectedRevision: control.revision });
    const b = await prepareEbReport(f, { assignment });
    await expect(f.dispatch("eb.report.accept", b.host, revise(b, { reportId: a.acceptRequest.reportId }))).rejects.toMatchObject({ code: "conflict" });
    expect((await b.queryAssignment()).reportCount).toBe(0);
  });
});

test("报告与分派查询拒绝跨项目伪造身份及其他执行会话", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    const control = await f.driver.get("SELECT revision FROM eb_engagement_control WHERE engagement_id=?", f.engagementId);
    const assignment = await f.dispatch("eb.assignment.create", f.host, { ...a.request, requestId: uuidv7(), expectedRevision: control.revision });
    const b = await prepareEbReport(f, { assignment });
    const accepted = await f.dispatch("eb.report.accept", a.host, a.acceptRequest);
    await expect(f.dispatch("eb.report.query", b.host, { engagementId: f.engagementId, requestId: a.acceptRequest.requestId })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.assignment.query", b.host, { engagementId: f.engagementId, assignmentId: a.assignmentId })).rejects.toMatchObject({ code: "authorization_error" });
    const foreign = createPrincipal("host", f.host.id, uuidv7());
    await expect(f.dispatch("eb.report.query", foreign, { engagementId: f.engagementId, requestId: a.acceptRequest.requestId })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: uuidv7() })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.report.accept", { ...a.host }, a.acceptRequest)).rejects.toMatchObject({ code: "authorization_error" });
    expect(await f.dispatch("eb.report.query", f.host, { engagementId: f.engagementId, requestId: a.acceptRequest.requestId })).toEqual(accepted);
  });
});

test("已有主机会话不能用请求正文切换成其他执行的报告归属", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    const otherSession = createPrincipal("host", f.host.id, f.engagementId, ["content_read"], undefined, "授权正文");
    await expect(f.dispatch("eb.report.accept", otherSession, a.acceptRequest)).rejects.toMatchObject({ code: "authorization_error" });
    expect((await a.queryAssignment()).reportCount).toBe(0);
  });
});

test("实际同域证据核全字节但保持未信任声明且未齐历史不启动审核", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f, { chunkBytes: 7 });
    const request = revise(a, { evidenceRefs: [{ ref: a.artifact.content_ref, hash: a.artifact.content_hash }, { ref: "尚未发布的证据", hash: null }], checklistResults: [{ itemId: "criterion:1", conclusion: "结果已声明", evidenceRefs: [a.artifact.content_ref] }] });
    const accepted = await f.dispatch("eb.report.accept", a.host, request);
    expect(accepted.phase).toBe("awaiting_evidence");
    const assembly = JSON.parse((await f.driver.get("SELECT body FROM eb_evidence_assemblies WHERE report_id=?", request.reportId)).body);
    expect(assembly.evidenceDeclarations).toEqual([{ ref: a.artifact.content_ref, hash: a.artifact.content_hash, status: "verified_bytes", trust: "untrusted" }, { ref: "尚未发布的证据", hash: null, status: "pending", trust: "untrusted" }]);
    expect(await f.driver.all("SELECT * FROM records WHERE id=?", a.artifact.artifact_id)).toHaveLength(0);
  });
});

test("证据摘要错误凭证来源和其他会话正文不能作为正式报告", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    await expect(f.dispatch("eb.report.accept", a.host, revise(a, { evidenceRefs: [{ ref: a.artifact.content_ref, hash: `sha256:${"b".repeat(64)}` }], checklistResults: [] }))).rejects.toMatchObject({ code: "conflict" });
    const source = await uploadEbArtifact(f, "授权正文", a.bytes);
    await expect(f.dispatch("eb.report.accept", a.host, { ...a.acceptRequest, reportArtifactRef: source.content_ref })).rejects.toMatchObject({ code: "authorization_error" });
    const credential = await uploadEbArtifact(f, a.sessionId, a.bytes, a.host, { category: "task_credential" });
    await expect(f.dispatch("eb.report.accept", a.host, { ...a.acceptRequest, reportArtifactRef: credential.content_ref })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.report.accept", a.host, { ...a.acceptRequest, reportArtifactRef: "https://example.invalid/report" })).rejects.toMatchObject({ code: "authorization_error" });
    const begun = await f.dispatch("artifact.store.begin", a.host, { engagement_id: f.engagementId, session_id: a.sessionId, payload_kind: "text", media_type: "text/plain" });
    const chunk = Buffer.from("未发布正文");
    await f.dispatch("artifact.store.append", a.host, { engagement_id: f.engagementId, session_id: a.sessionId, upload_id: begun.upload_id, ordinal: 0, data: chunk.toString("base64"), chunk_hash: `sha256:${createHash("sha256").update(chunk).digest("hex")}` });
    await expect(f.dispatch("eb.report.accept", a.host, { ...a.acceptRequest, reportArtifactRef: `${begun.artifact_id}@v1` })).rejects.toMatchObject({ code: "authorization_error" });
    expect((await a.queryAssignment()).reportCount).toBe(0);
  });
});

test("过期租约和旧控制器栅栏拒绝新增报告", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    const now = Date.parse(await f.driver.now());
    f.driver.now = async () => new Date(now + 60001).toISOString();
    await expect(f.dispatch("eb.report.accept", a.host, a.acceptRequest)).rejects.toMatchObject({ code: "stale_version" });
    f.driver.now = async () => new Date(now).toISOString();
    await f.dispatch("eb.authority.activate", f.host, f.activation({ requestId: uuidv7(), expectedRevision: a.revision, recoveryIncarnation: "新恢复进程" }));
    await expect(f.dispatch("eb.report.accept", a.host, a.acceptRequest)).rejects.toMatchObject({ code: "stale_version" });
    expect((await a.queryAssignment()).reportCount).toBe(0);
  });
});

test("正文读完后再次核验目录和当前执行而不靠预检结果提交", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f, { chunkBytes: 7 });
    await f.driver.exec("CREATE TRIGGER eb_report_fence_changes AFTER INSERT ON events WHEN NEW.event_type='artifact.content.read' BEGIN UPDATE eb_engagement_control SET manager_epoch=manager_epoch+1; END");
    await expect(f.dispatch("eb.report.accept", a.host, a.acceptRequest)).rejects.toMatchObject({ code: "stale_version" });
    expect((await a.queryAssignment()).reportCount).toBe(0);
    await f.driver.exec("DROP TRIGGER eb_report_fence_changes");
  });
});

test("旧扩展 SQL 布局标记在真实关闭重开时明确拒绝", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await f.driver.run("UPDATE metadata SET value=? WHERE key='storage_format'", "authority-sql/5+ez-buddy-lifecycle/1");
    await expect(f.closeAndReopen()).rejects.toMatchObject({ code: "unsupported_schema_version" });
  });
});

test("全字节读取后的目录变化必须在短提交事务重新拒绝", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const a = await prepareEbReport(f);
    await f.driver.exec("CREATE TRIGGER eb_report_catalog_changes AFTER INSERT ON events WHEN NEW.event_type='artifact.content.read' BEGIN UPDATE artifact_catalog SET body=json_set(body,'$.content_hash','sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'); END");
    await expect(f.dispatch("eb.report.accept", a.host, a.acceptRequest)).rejects.toMatchObject({ code: "stale_version" });
    expect((await a.queryAssignment()).reportCount).toBe(0);
    await f.driver.exec("DROP TRIGGER eb_report_catalog_changes");
  });
});

const validateReportContent = compileSchema({ ...coreSchema, $id: "https://taric.dev/test/report-base64", $ref: "#/$defs/ebReportContent" });

for (const { bytes, canonical, noncanonical } of [
  { bytes: [0], canonical: "AA==", noncanonical: "AB==" },
  { bytes: [0, 0], canonical: "AAA=", noncanonical: "AAB=" },
]) {
  test(`真实报告原字节保持规范编码与锁定摘要一致并拒绝 ${noncanonical}`, async () => {
    await withEbAuthority(async (f: Fixture) => {
      const a = await prepareEbReport(f, { bytes: Buffer.from(bytes), chunkBytes: 1 });
      expect(a.content.reportBytesBase64).toBe(canonical);
      expect(validateReportContent(a.content)).toBe(true);
      expect(validateReportContent({ ...a.content, reportBytesBase64: noncanonical })).toBe(false);
      expect(a.acceptRequest.payloadHash).toBe(ebDigest({ ...a.content, reportBytesBase64: canonical }));
      expect(a.acceptRequest.payloadHash).not.toBe(ebDigest({ ...a.content, reportBytesBase64: noncanonical }));
      expect(await f.dispatch("eb.report.accept", a.host, a.acceptRequest)).toMatchObject({ status: "REPORT_ACCEPTED" });
      const stored = await f.driver.get("SELECT payload_hash FROM eb_reports WHERE report_id=?", a.acceptRequest.reportId);
      expect(stored.payload_hash).toBe(a.acceptRequest.payloadHash);
    });
  });
}
