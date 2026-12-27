import { expect, test } from "bun:test";
import { compileSchema, createPrincipal, uuidv7 } from "@taric/core";
import { coreSchema } from "@taric/schemas";
import { createHash } from "node:crypto";
import { withEbAuthority, prepareEbReport, uploadEbArtifact, ebDigest } from "../../core/test/helpers/ez-buddy.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepareReview } from "../../core/dist/ez-buddy/reviews.js";
type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];
const assignmentSchema = compileSchema({ $defs: coreSchema.$defs, $ref: "#/$defs/ebAssignmentQueryResult" });
async function ready(f: Fixture, missing = false, nullHash = false, watermark = 3, text: { report?: string; evidence?: string } = {}) {
  const a = await prepareEbReport(f, { chunkBytes: 8, ...(text.report === undefined ? {} : { bytes: text.report }) });
  const evidence = await uploadEbArtifact(f, a.sessionId, text.evidence ?? "证据原文字节", a.host, { chunkBytes: 5 });
  const content = { ...a.content, historyWatermark: { ...a.content.historyWatermark, throughSequence: watermark }, checklistResults: missing ? [] : [{ itemId: "criterion:1", conclusion: "声明", evidenceRefs: [evidence.content_ref] }], evidenceRefs: [{ ref: evidence.content_ref, hash: nullHash ? null : evidence.content_hash }] };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const request = { ...fields, reportArtifactRef: a.artifact.content_ref, payloadHash: ebDigest(content) };
  let previousHash: string | null = null;
  for (let sequence = 1; sequence <= (watermark === 0 ? 0 : watermark + 1); sequence++) {
    const result = await f.dispatch("eb.history.append", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: a.sessionId, branchId: "main", sequence, previousHash, event: { 内容: `真实历史${sequence}` } });
    previousHash = result.hash;
  }
  const accepted = await f.dispatch("eb.report.accept", a.host, request);
  const query = { engagementId: f.engagementId, reviewCaseId: accepted.reviewCaseId };
  const freeze = { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: { ...request.historyWatermark } };
  return { a, evidence, request, accepted, query, freeze };
}
test.each(["报告", "证据"] as const)("冻结审核度量排除%s中的完整认证头和多项Cookie秘密", async (source) => {
  await withEbAuthority(async (f: Fixture) => {
    const sensitiveText = "Authorization: Bearer bearer-secret\r\nCookie: first=first-cookie-value; sessionid=session-cookie-secret\r\npassword='password-secret'\r\ntoken=\"token-secret\"\r\n公开标记 e\u0301";
    const redactedText = 'Authorization: "[已脱敏]"\r\nCookie: "[已脱敏]"\r\npassword="[已脱敏]"\r\ntoken="[已脱敏]"\r\n公开标记 e\u0301';
    const r = await ready(f, false, false, 0, {
      report: source === "报告" ? sensitiveText : "报告公开正文", evidence: source === "证据" ? sensitiveText : "证据公开正文",
    });
    await f.dispatch("eb.review.freeze", f.host, r.freeze);
    const snapshot = (await f.dispatch("eb.review.query", f.host, r.query)).currentSnapshot!;
    const expectedText = JSON.stringify({
      version: "host-review-item/1", criterion: { itemId: "criterion:1", text: "只访问回环目标" },
      report: source === "报告" ? redactedText : "报告公开正文",
      evidence: [{ ref: r.evidence.content_ref, text: source === "证据" ? redactedText : "证据公开正文" }],
    });
    expect(snapshot.checklistResults[0]!.evidenceRefs).toEqual([r.evidence.content_ref]);
    expect(snapshot.reviewItems).toEqual([{ itemId: "criterion:1", redactedBytes: Buffer.byteLength(expectedText), tokenCount: Math.ceil(Buffer.byteLength(expectedText) / 4), contentHash: ebDigest(expectedText) }]);
  });
});
test("最终报告冻结查询冷重开与同源幂等保留原始停止状态", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const r = await ready(f, true, true);
    expect(await f.dispatch("eb.review.query", f.host, r.query)).toMatchObject({ phase: "awaiting_evidence", currentSnapshot: null });
    const frozen = await f.dispatch("eb.review.freeze", f.host, r.freeze);
    expect(await f.dispatch("eb.review.freeze", f.host, r.freeze)).toEqual(frozen);
    expect(await f.dispatch("eb.review.freeze", f.host, { ...r.freeze, requestId: uuidv7() })).toEqual(frozen);
    const result = await f.dispatch("eb.review.query", f.host, r.query);
    expect(result.currentSnapshot).toMatchObject({ criteria: [{ itemId: "criterion:1", text: "只访问回环目标" }], missingChecklistItems: ["criterion:1"], snapshotHash: frozen.snapshotHash, historyHeadHash: ebDigest({ 内容: "真实历史3" }) });
    expect(result.currentSnapshot.historySegments).toHaveLength(3);
    const { snapshotHash, ...body } = result.currentSnapshot;
    expect(ebDigest(body)).toBe(snapshotHash);
    const assignment = await r.a.queryAssignment();
    expect(assignment.phase).toBe("awaiting_audit");
    expect(assignment.reviewCases[0].phase).toBe("awaiting_audit");
    expect(assignmentSchema(assignment)).toBe(true);
    expect((await f.driver.get("SELECT status FROM eb_runtime_effects WHERE kind='stop'")).status).toBe("requested");
    await f.closeAndReopen();
    expect(await f.dispatch("eb.review.query", f.host, r.query)).toEqual(result);
  });
});
test("非空摘要证据仍缺来源时拒绝且真实归档后可冻结", async () => {
 await withEbAuthority(async (f: Fixture) => {
  const a = await prepareEbReport(f, { chunkBytes: 8 });
  const sessionId = "延迟归档证据";
  await f.dispatch("artifact.session.bind", f.host, { engagement_id: f.engagementId, session_id: sessionId, root: join(f.contentRoot, sessionId), mode: "host-session" });
  const bytes = Buffer.from("最终报告受理后才归档的真实证据");
  const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const common = { engagement_id: f.engagementId, session_id: sessionId };
  const upload = await f.dispatch("artifact.store.begin", f.host, { ...common, payload_kind: "text", media_type: "text/plain", expected_bytes: bytes.length, expected_hash: hash });
  const ref = `${upload.artifact_id}@v${upload.version}`;
  const content = { ...a.content, checklistResults: [], evidenceRefs: [{ ref, hash }], historyWatermark: { ...a.content.historyWatermark, throughSequence: 0 } };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await f.dispatch("eb.report.accept", a.host, { ...fields, reportArtifactRef: a.artifact.content_ref, payloadHash: ebDigest(content) });
  const freeze = { engagementId: f.engagementId, requestId: uuidv7(), reviewCaseId: accepted.reviewCaseId, expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark };
  const assembly = async () => {
   const row = await f.driver.get("SELECT status,body FROM eb_evidence_assemblies");
   return { status: row.status, ...JSON.parse(row.body) };
  };
  expect((await assembly()).evidenceDeclarations).toEqual([{ ref, hash, status: "pending", trust: "untrusted" }]);
  await expect(f.dispatch("eb.review.freeze", f.host, freeze)).rejects.toMatchObject({ code: "conflict" });
  expect((await f.driver.get("SELECT count(*) AS total FROM eb_review_snapshot_revisions")).total).toBe(0);
  const pendingAssignment = await a.queryAssignment();
  expect(pendingAssignment.reviewCases[0].phase).toBe("awaiting_evidence");
  expect(assignmentSchema(pendingAssignment)).toBe(true);
  await f.dispatch("artifact.store.append", f.host, { ...common, upload_id: upload.upload_id, ordinal: 0, data: bytes.toString("base64"), chunk_hash: hash });
  const stored = await f.dispatch("artifact.store.commit", f.host, { ...common, upload_id: upload.upload_id, total_bytes: bytes.length, chunk_count: 1, content_hash: hash });
  expect(stored).toMatchObject({ content_ref: ref, content_hash: hash, content_status: "available", integrity_status: "verified" });
  expect((await assembly()).evidenceDeclarations[0].status).toBe("pending");
  expect(await f.dispatch("eb.review.freeze", f.host, freeze)).toMatchObject({ snapshotRevision: 1, phase: "awaiting_audit" });
  expect(await assembly()).toMatchObject({ status: "ready", historyStatus: "ready", evidenceDeclarations: [{ ref, hash, status: "verified_bytes", trust: "untrusted" }] });
  const snapshot = (await f.dispatch("eb.review.query", f.host, { engagementId: f.engagementId, reviewCaseId: accepted.reviewCaseId })).currentSnapshot;
  expect(snapshot.evidence).toMatchObject([{ ref, declaredHash: hash, hash, trust: "untrusted" }]);
  const assignment = await a.queryAssignment();
  expect(assignment.phase).toBe("awaiting_audit");
  expect(assignment.reviewCases[0].phase).toBe("awaiting_audit");
  expect(assignmentSchema(assignment)).toBe(true);
 });
});
for (const kind of ["水位", "缺段", "坏链", "错fence", "错epoch", "错hash", "旧报告", "外域证据", "正文篡改", "证据篡改", "非管理者", "执行会话", "故障回滚"]) {
 test(`审核冻结拒绝${kind}且不留下半快照`, async () => {
  await withEbAuthority(async (f: Fixture) => {
   const r = await ready(f); let principal = f.host;
   const prepared = await f.store.withEzBuddyTransaction({ id: f.host.id, role: "host", engagementId: f.engagementId }, "eb.review.query", (tx: Parameters<typeof prepareReview>[0]) => prepareReview(tx, { id: f.host.id, role: "host", engagementId: f.engagementId }, r.freeze));
   expect(prepared.source?.reportId).toBe(r.a.acceptRequest.reportId);
   if (kind === "水位") r.freeze.sourceWatermark.throughSequence = 2;
   if (kind === "缺段") await f.driver.run("DELETE FROM eb_history_segments WHERE sequence=2");
   if (kind === "坏链") await f.driver.run("UPDATE eb_history_segments SET previous_hash='坏链' WHERE sequence=2");
   if (kind === "错fence") await f.driver.run("UPDATE eb_reports SET body=json_set(body,'$.fence.runId',?)", uuidv7());
   if (kind === "错epoch") await f.driver.run("UPDATE eb_reports SET body=json_set(body,'$.fence.managerEpoch',99)");
   if (kind === "错hash") await f.driver.run("UPDATE artifact_catalog SET body=json_set(body,'$.content_hash',?) WHERE content_ref=?", `sha256:${"a".repeat(64)}`, r.evidence.content_ref);
   if (kind === "旧报告") await f.driver.run("INSERT INTO eb_reports(report_id,engagement_id,request_id,assignment_id,report_revision,submission_kind,payload_hash,report_artifact_ref,run_id,attempt_id,session_id,body) SELECT report_id,engagement_id,request_id||'新',assignment_id,report_revision+1,submission_kind,payload_hash,report_artifact_ref,run_id,attempt_id,session_id,body FROM eb_reports");
   // B3-6 核心表换绑守卫会直接拒绝跨项目换绑；该夹具模拟的是已落库的外域证据行，需显式绕过触发器。
   if (kind === "外域证据") {
    await f.driver.run("DROP TRIGGER artifact_catalog_tenant_nonempty");
    await f.driver.run("UPDATE artifact_catalog SET engagement_id=? WHERE content_ref=?", uuidv7(), r.evidence.content_ref);
   }
   if (kind === "正文篡改" || kind === "证据篡改") {
    const ref = kind === "证据篡改" ? r.evidence.content_ref : r.a.artifact.content_ref;
    const chunk = await f.driver.get("SELECT relative_path FROM artifact_chunks WHERE content_ref=? LIMIT 1", ref);
    const file = join(f.contentRoot, r.a.sessionId, chunk.relative_path); const bytes = await readFile(file); bytes[0] ^= 1; await writeFile(file, bytes);
   }
   if (kind === "非管理者") principal = createPrincipal("host", "其他主机", f.engagementId);
   if (kind === "执行会话") principal = r.a.host;
   if (kind === "故障回滚") f.injectFailure("review.after-insert");
   const code = kind === "故障回滚" ? "internal_error" : kind === "非管理者" || kind === "执行会话" ? "authorization_error" : kind === "错epoch" ? "stale_version" : "conflict";
   await expect(f.dispatch("eb.review.freeze", principal, r.freeze)).rejects.toMatchObject({ code });
   expect((await f.driver.get("SELECT count(*) AS total FROM eb_review_snapshot_revisions")).total).toBe(0);
    expect(await f.dispatch("eb.review.query", f.host, r.query)).toMatchObject({ phase: "awaiting_audit", currentSnapshot: null });
   if (kind === "非管理者" || kind === "执行会话") await expect(f.dispatch("eb.review.query", principal, r.query)).rejects.toMatchObject({ code: "authorization_error" });
  });
 });
}
test("并发同源只产生一个修订且异内容请求号冲突", async () => {
 await withEbAuthority(async (f: Fixture) => {
  const r = await ready(f); const other = await f.secondConnection();
  const values = await Promise.all([f.dispatch("eb.review.freeze", f.host, r.freeze), other.dispatch("eb.review.freeze", f.host, { ...r.freeze, requestId: uuidv7() })]);
  expect(values[0]).toEqual(values[1]);
  expect((await f.driver.get("SELECT count(*) AS total FROM eb_review_snapshot_revisions")).total).toBe(1);
  await expect(f.dispatch("eb.review.freeze", f.host, { ...r.freeze, sourceWatermark: { ...r.freeze.sourceWatermark, throughSequence: 2 } })).rejects.toMatchObject({ code: "idempotency_conflict" });
 });
});
test("未知及跨域案例查询与冻结以精确权限错误拒绝", async () => {
 await withEbAuthority(async (f: Fixture) => {
  const r = await ready(f);
  const unknownCase = uuidv7();
  const otherDomain = createPrincipal("host", f.host.id, uuidv7());
  await expect(f.dispatch("eb.review.query", f.host, { ...r.query, reviewCaseId: unknownCase })).rejects.toMatchObject({ code: "authorization_error" });
  await expect(f.dispatch("eb.review.freeze", f.host, { ...r.freeze, reviewCaseId: unknownCase })).rejects.toMatchObject({ code: "authorization_error" });
  await expect(f.dispatch("eb.review.query", otherDomain, r.query)).rejects.toMatchObject({ code: "authorization_error" });
  await expect(f.dispatch("eb.review.freeze", otherDomain, r.freeze)).rejects.toMatchObject({ code: "authorization_error" });
 });
});
test("恢复后当前管理者可冻结历史epoch来源且目录变化与CAS失败均原子拒绝", async () => {
 await withEbAuthority(async (f: Fixture) => {
  const r = await ready(f);
  const oldEpoch = r.a.execution.fence.managerEpoch;
  const revision = (await f.driver.get("SELECT revision FROM eb_engagement_control")).revision;
  await f.dispatch("eb.authority.activate", f.host, f.activation({ expectedRevision: revision, requestId: uuidv7(), supervisorIncarnation: "主机一:启动二:监管二", recoveryIncarnation: "恢复二" }));
  expect((await f.driver.get("SELECT manager_epoch FROM eb_engagement_control")).manager_epoch).toBe(oldEpoch + 1);
  await expect(f.dispatch("eb.review.freeze", f.host, { ...r.freeze, expectedSnapshotRevision: 9 })).rejects.toMatchObject({ code: "stale_version" });
  const frozen = await f.dispatch("eb.review.freeze", f.host, r.freeze);
  expect(frozen.snapshotRevision).toBe(1);
  expect((await f.dispatch("eb.review.query", f.host, r.query)).currentSnapshot.solverFence.managerEpoch).toBe(r.a.execution.fence.managerEpoch);
 });
});
test("throughSequence为零冻结空历史前缀", async () => {
 await withEbAuthority(async (f: Fixture) => {
  const r = await ready(f, false, false, 0);
  const result = await f.dispatch("eb.review.freeze", f.host, r.freeze);
  expect((await f.dispatch("eb.review.query", f.host, r.query)).currentSnapshot).toMatchObject({ snapshotHash: result.snapshotHash, historySegments: [], historyHeadHash: null });
 });
});
for (const field of ["多项", "漏项", "hash", "状态"]) {
 test(`汇编声明${field}不一致不能冻结`, async () => {
  await withEbAuthority(async (f: Fixture) => {
   const r = await ready(f);
   const record = await f.driver.get("SELECT body FROM eb_evidence_assemblies"); const body = JSON.parse(record.body);
   if (field === "多项") body.evidenceDeclarations.push({ ...body.evidenceDeclarations[0] });
   if (field === "漏项") body.evidenceDeclarations = [];
   if (field === "hash") body.evidenceDeclarations[0].hash = `sha256:${"b".repeat(64)}`;
   if (field === "状态") body.evidenceDeclarations[0].status = "已完成";
   await f.driver.run("UPDATE eb_evidence_assemblies SET body=?", JSON.stringify(body));
   await expect(f.dispatch("eb.review.freeze", f.host, r.freeze)).rejects.toMatchObject({ code: "conflict" });
  });
 });
}
test("查询拒绝快照正文篡改且存储元数据与真实布局一致", async () => {
 await withEbAuthority(async (f: Fixture) => {
  const r = await ready(f); await f.dispatch("eb.review.freeze", f.host, r.freeze);
  expect((await f.driver.get("SELECT value FROM metadata WHERE key='storage_format'")).value).toBe("authority-sql/5+ez-buddy-lifecycle/9+ez-buddy-workbench/35");
  await f.driver.run("UPDATE eb_review_cases SET snapshot_body=json_set(snapshot_body,'$.solverSession','伪造会话')");
  await expect(f.dispatch("eb.review.query", f.host, r.query)).rejects.toMatchObject({ code: "conflict" });
 });
});
test("字节读取期间目录变化最终事务必须拒绝", async () => {
 await withEbAuthority(async (f: Fixture) => {
  const r = await ready(f);
  await f.driver.exec("CREATE TRIGGER review_catalog_changed AFTER INSERT ON events WHEN NEW.event_type='artifact.content.read' BEGIN UPDATE artifact_catalog SET body=json_set(body,'$.media_type','变更'); END");
  await expect(f.dispatch("eb.review.freeze", f.host, r.freeze)).rejects.toMatchObject({ code: "stale_version" });
  expect((await f.driver.get("SELECT count(*) AS total FROM eb_review_snapshot_revisions")).total).toBe(0);
 });
});
test("不同来源的旧CAS拒绝且旧不可变修订不覆盖", async () => {
 await withEbAuthority(async (f: Fixture) => {
  const r = await ready(f); const frozen = await f.dispatch("eb.review.freeze", f.host, r.freeze);
  const event = { 内容: "修正第三段来源" }; const hash = ebDigest(event);
  await f.driver.run("UPDATE eb_history_segments SET body=?,content_hash=? WHERE sequence=3 AND session_id=?", JSON.stringify(event), hash, r.a.sessionId);
  await expect(f.dispatch("eb.review.freeze", f.host, { ...r.freeze, requestId: uuidv7() })).rejects.toMatchObject({ code: "stale_version" });
  expect((await f.driver.get("SELECT snapshot_hash FROM eb_review_snapshot_revisions WHERE revision=1")).snapshot_hash).toBe(frozen.snapshotHash);
  expect((await f.driver.get("SELECT snapshot_revision FROM eb_review_cases")).snapshot_revision).toBe(1);
 });
});
for (const kind of ["凭证", "其他分派", "版本引用"]) {
 test(`证据${kind}不能进入审核快照`, async () => {
  await withEbAuthority(async (f: Fixture) => {
   const r = await ready(f);
   const row = await f.driver.get("SELECT body FROM artifact_catalog WHERE content_ref=?", r.evidence.content_ref); const body = JSON.parse(row.body);
   if (kind === "凭证") body.category = "task_credential";
   if (kind === "其他分派") body.work_run_id = uuidv7();
   if (kind === "版本引用") body.version = 2;
   await f.driver.run("UPDATE artifact_catalog SET body=? WHERE content_ref=?", JSON.stringify(body), r.evidence.content_ref);
   await expect(f.dispatch("eb.review.freeze", f.host, r.freeze)).rejects.toMatchObject({ code: kind === "版本引用" ? "conflict" : "authorization_error" });
  });
 });
}
