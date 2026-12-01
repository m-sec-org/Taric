import { expect, test } from "bun:test";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPrincipal, registerTransportPrincipal, uuidv7 } from "@taric/core";
import { ebDigest, prepareEbReport, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];
const record = "eb.review.observation.record";
const dispose = "eb.review.observation.dispose";
const query = "eb.review.observation.query";

async function review(f: Fixture, frozen = true) {
  const report = await prepareEbReport(f);
  const evidence = await uploadEbArtifact(f, report.sessionId, "合成证据正文", report.host);
  const content = {
    ...report.content,
    checklistResults: [{ itemId: "criterion:1", conclusion: "已记录", evidenceRefs: [evidence.content_ref] }],
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
    historyWatermark: { ...report.content.historyWatermark, throughSequence: 0 },
  };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await f.dispatch("eb.report.accept", report.host, {
    ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: ebDigest(content),
  });
  const input = { engagementId: f.engagementId, reviewCaseId: accepted.reviewCaseId };
  const snapshot = frozen ? await f.dispatch("eb.review.freeze", f.host, {
    ...input, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark,
  }) : null;
  const operator = createPrincipal("operator", f.operator.id, f.engagementId);
  const request = {
    ...input, requestId: uuidv7(), reportRevision: 1, observation: "  响应头未采集  ",
    source: { kind: "missing", reason: "not_captured" },
  };
  return { input, operator, request, snapshot, evidence };
}

test("records a missing observation before freeze and replays its receipt without another audit event", async () => {
  await withEbAuthority(async f => {
    const r = await review(f, false);
    const before = await f.dispatch("eb.review.query", f.host, r.input);
    const saved = await f.dispatch(record, r.operator, r.request);
    expect(saved).toEqual({ observationId: expect.any(String), revision: 1, status: "open" });
    expect(await f.dispatch(record, r.operator, r.request)).toEqual(saved);
    await expect(f.dispatch(record, r.operator, { ...r.request, observation: "不同备注" })).rejects.toMatchObject({ code: "idempotency_conflict" });
    const audits = await f.dispatch("eb.audit.query", r.operator, { engagementId: f.engagementId, limit: 100 });
    const event = audits.items.filter((item: { eventType: string }) => item.eventType === record);
    expect(event).toHaveLength(1);
    const stored = await f.driver.get("SELECT commit_seq,escalated_lead_id FROM eb_review_observation_revisions");
    expect(stored).toEqual({ commit_seq: event[0].seq, escalated_lead_id: null });
    const audit = await f.driver.get("SELECT payload FROM events WHERE event_type=?", record);
    expect(JSON.parse(audit.payload)).toMatchObject({ observationId: saved.observationId, observationRevision: 1, status: "open" });
    expect(audit.payload).not.toContain("响应头未采集");
    expect(audit.payload).not.toContain("not_captured");
    expect(await f.dispatch("eb.review.query", f.host, r.input)).toEqual(before);
    await f.closeAndReopen();
    const page = await f.dispatch(query, r.operator, r.input);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toEqual({
      ...saved, observation: "响应头未采集", reason: null, submittedBy: r.operator.id,
      submittedAt: expect.any(String), source: r.request.source,
    });
    expect(page.nextCursor).toBeNull();
  });
});

test("requires an authenticated project operator and uses the same error for hidden or absent cases", async () => {
  await withEbAuthority(async f => {
    const r = await review(f, false);
    const denied = registerTransportPrincipal({ role: "operator", id: r.operator.id, engagement_id: f.engagementId, capabilities: [], transport_verified: true });
    for (const principal of [f.host, f.operator, createPrincipal("operator", r.operator.id, uuidv7()), denied]) {
      await expect(f.dispatch(record, principal, r.request)).rejects.toMatchObject({ code: "authorization_error" });
      await expect(f.dispatch(query, principal, r.input)).rejects.toMatchObject({ code: "authorization_error" });
    }
    const foreign = await f.dispatch("engagement.init", f.operator, { scope: { allowed_targets: ["https://example.invalid"], excluded_targets: [], rules_of_engagement_ref: "roe:合成" } });
    const other = createPrincipal("operator", r.operator.id, foreign.id);
    const foreignInput = { ...r.input, engagementId: foreign.id };
    const unknownInput = { ...foreignInput, reviewCaseId: uuidv7() };
    for (const input of [foreignInput, unknownInput]) {
      await expect(f.dispatch(query, other, input)).rejects.toMatchObject({ code: "authorization_error" });
      await expect(f.dispatch(record, other, { ...r.request, ...input })).rejects.toMatchObject({ code: "authorization_error" });
    }
    await expect(f.dispatch(record, r.operator, { ...r.request, reportRevision: 2 })).rejects.toMatchObject({ code: "stale_version" });
    await f.driver.run("DELETE FROM eb_reports WHERE engagement_id=?", f.engagementId);
    await expect(f.dispatch(record, r.operator, r.request)).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("validates strict observation inputs and their trimmed text limits", async () => {
  await withEbAuthority(async f => {
    const r = await review(f, false);
    for (const change of [
      { observation: " \n " }, { observation: "字".repeat(513) }, { submittedBy: "外部主体" },
      { source: { ...r.request.source, hash: ebDigest("调用者摘要") } },
      { source: { kind: "missing", reason: "unknown" } },
    ]) {
      await expect(f.dispatch(record, r.operator, { ...r.request, ...change })).rejects.toMatchObject({ code: "validation_error" });
    }
    const saved = await f.dispatch(record, r.operator, { ...r.request, observation: ` ${"字".repeat(512)} ` });
    const changes = { ...r.input, requestId: uuidv7(), observationId: saved.observationId, expectedRevision: 1, status: "resolved" };
    for (const change of [{ reason: "\t" }, { reason: "字".repeat(513) }, { reason: "合成理由", submittedAt: "外部时间" }]) {
      await expect(f.dispatch(dispose, r.operator, { ...changes, ...change })).rejects.toMatchObject({ code: "validation_error" });
    }
    await expect(f.dispatch(query, r.operator, { ...r.input, limit: 101 })).rejects.toMatchObject({ code: "validation_error" });
  });
});

test("binds archived sources to the exact case snapshot and current catalog", async () => {
  await withEbAuthority(async f => {
    const r = await review(f);
    const other = await review(f);
    const archived = { ...r.request, source: { kind: "archived", snapshotRevision: 1, evidenceRef: r.evidence.content_ref } };
    await expect(f.dispatch(record, r.operator, { ...archived, source: { ...archived.source, snapshotRevision: 2 } })).rejects.toMatchObject({ code: "archive_pending" });
    await expect(f.dispatch(record, r.operator, { ...archived, source: { ...archived.source, evidenceRef: other.evidence.content_ref } })).rejects.toMatchObject({ code: "source_acl_denied" });
    await f.driver.run("UPDATE artifact_catalog SET body=json_set(body,'$.content_hash',?) WHERE content_ref=?", ebDigest("其他摘要"), r.evidence.content_ref);
    await expect(f.dispatch(record, r.operator, archived)).rejects.toMatchObject({ code: "source_snapshot_changed" });
    await f.driver.run("UPDATE artifact_catalog SET body=json_set(body,'$.content_hash',?,'$.content_status','expired') WHERE content_ref=?", r.evidence.content_hash, r.evidence.content_ref);
    await expect(f.dispatch(record, r.operator, archived)).rejects.toMatchObject({ code: "source_incomplete" });
    await f.driver.run("UPDATE artifact_catalog SET body=json_set(body,'$.content_status','available') WHERE content_ref=?", r.evidence.content_ref);
    const saved = await f.dispatch(record, r.operator, archived);
    const position = {
      snapshotRevision: 1, snapshotHash: r.snapshot.snapshotHash,
      evidenceRef: r.evidence.content_ref, hash: r.evidence.content_hash,
    };
    const page = await f.dispatch(query, r.operator, r.input);
    expect(page.items[0]).toMatchObject({ ...saved, source: { kind: "archived", position, availability: "available" } });
    expect(JSON.stringify(page)).not.toContain("合成证据正文");
    expect((await f.driver.get("SELECT payload FROM events WHERE event_type=?", record)).payload).not.toContain(r.evidence.content_ref);
    await f.driver.run("UPDATE artifact_catalog SET category='task_credential' WHERE content_ref=?", r.evidence.content_ref);
    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code: "source_acl_denied" });
    await f.driver.run("UPDATE artifact_catalog SET category=NULL,body=json_set(body,'$.content_status','expired') WHERE content_ref=?", r.evidence.content_ref);
    expect((await f.dispatch(query, r.operator, r.input)).items[0].source).toEqual({ kind: "archived", position, availability: "unavailable" });
    await f.driver.run("DELETE FROM artifact_catalog WHERE content_ref=?", r.evidence.content_ref);
    expect((await f.dispatch(query, r.operator, r.input)).items[0].source).toEqual({ kind: "archived", position, availability: "unavailable" });
  });
});

test("checks archived evidence bytes without changing the observation's frozen position", async () => {
  await withEbAuthority(async f => {
    const r = await review(f);
    const evidenceRef = r.evidence.content_ref;
    const archived = { ...r.request, source: { kind: "archived", snapshotRevision: 1, evidenceRef } };
    const chunk = await f.driver.get("SELECT relative_path FROM artifact_chunks WHERE content_ref=? ORDER BY ordinal DESC LIMIT 1", evidenceRef);
    const path = join(f.contentRoot, r.evidence.session_id, chunk.relative_path);
    const bytes = await readFile(path);
    await unlink(path);
    await expect(f.dispatch(record, r.operator, archived)).rejects.toMatchObject({ code: "source_incomplete" });
    await writeFile(path, bytes);
    const saved = await f.dispatch(record, r.operator, archived);
    const position = {
      snapshotRevision: 1, snapshotHash: r.snapshot.snapshotHash, evidenceRef, hash: r.evidence.content_hash,
    };
    const source = await f.driver.get("SELECT source_body FROM eb_review_observation_revisions");
    const catalog = await f.driver.get("SELECT body FROM artifact_catalog WHERE content_ref=?", evidenceRef);
    await unlink(path);
    const page = await f.dispatch(query, r.operator, r.input);
    expect(page.items[0]).toMatchObject({ ...saved, source: { kind: "archived", position, availability: "unavailable" } });
    expect(await f.driver.get("SELECT source_body FROM eb_review_observation_revisions")).toEqual(source);
    expect(await f.driver.get("SELECT body FROM artifact_catalog WHERE content_ref=?", evidenceRef)).toEqual(catalog);
    await writeFile(path, Buffer.alloc(bytes.length));
    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code: "source_snapshot_changed" });
    await writeFile(path, bytes);
    expect((await f.dispatch(query, r.operator, r.input)).items[0].source).toEqual({ kind: "archived", position, availability: "available" });
  });
});

test("makes concurrent dispositions compare and swap against immutable revisions", async () => {
  await withEbAuthority(async f => {
    const r = await review(f);
    const saved = await f.dispatch(record, r.operator, r.request);
    const other = await f.secondConnection();
    const common = { ...r.input, observationId: saved.observationId, expectedRevision: 1, status: "deferred" };
    const changes = [{ ...common, requestId: uuidv7(), reason: "  待复核一  " }, { ...common, requestId: uuidv7(), reason: "  待复核二  " }];
    const results = await Promise.allSettled([f.dispatch(dispose, r.operator, changes[0]), other.dispatch(dispose, r.operator, changes[1])]);
    const winner = results.findIndex(result => result.status === "fulfilled");
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: { code: "stale_version" } });
    expect(await f.dispatch(dispose, r.operator, changes[winner])).toEqual({ ...saved, revision: 2, status: "deferred" });
    expect(await f.driver.all("SELECT revision,status,reason,escalated_lead_id FROM eb_review_observation_revisions ORDER BY revision")).toEqual([
      { revision: 1, status: "open", reason: null, escalated_lead_id: null },
      { revision: 2, status: "deferred", reason: changes[winner].reason.trim(), escalated_lead_id: null },
    ]);
    const events = await f.driver.all("SELECT payload FROM events WHERE event_type=?", dispose);
    expect(events).toHaveLength(1);
    expect(events[0].payload).not.toContain("待复核");
    const next = { ...common, expectedRevision: 2, reason: "已复核" };
    await expect(f.dispatch(dispose, r.operator, { ...next, requestId: uuidv7() })).rejects.toMatchObject({ code: "conflict" });
    const reopened = await f.dispatch(dispose, r.operator, { ...next, requestId: uuidv7(), status: "open" });
    expect(reopened).toMatchObject({ status: "open", revision: 3 });
    const resolved = await f.dispatch(dispose, r.operator, { ...next, requestId: uuidv7(), expectedRevision: 3, status: "resolved" });
    expect(resolved).toMatchObject({ status: "resolved", revision: 4 });
    await expect(f.dispatch(dispose, r.operator, { ...next, requestId: uuidv7(), expectedRevision: 4, status: "open" })).rejects.toMatchObject({ code: "conflict" });
    expect((await f.dispatch(query, r.operator, r.input)).items).toMatchObject([{ ...resolved, reason: "已复核" }]);
  });
});

test("binds page cursors to the operator and case and preserves revisions at readSeq", async () => {
  await withEbAuthority(async f => {
    const r = await review(f, false);
    const other = await review(f, false);
    const first = await f.dispatch(record, r.operator, r.request);
    const second = await f.dispatch(record, r.operator, { ...r.request, requestId: uuidv7() });
    const page = await f.dispatch(query, r.operator, { ...r.input, limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject(first);
    expect(typeof page.nextCursor).toBe("string");
    expect(typeof page.readSeq).toBe("number");
    const changed = await f.dispatch(dispose, r.operator, { ...r.input, requestId: uuidv7(), observationId: second.observationId, expectedRevision: 1, status: "resolved", reason: "已复核" });
    const third = await f.dispatch(record, r.operator, { ...r.request, requestId: uuidv7() });
    const pageInput = { ...r.input, limit: 1, cursor: page.nextCursor };
    expect(await f.dispatch(query, r.operator, pageInput)).toMatchObject({ items: [expect.objectContaining(second)], nextCursor: null, readSeq: page.readSeq });
    expect((await f.dispatch(query, r.operator, r.input)).items).toMatchObject([first, changed, third]);
    const otherOperator = createPrincipal("operator", "其他项目操作员", f.engagementId);
    await expect(f.dispatch(query, otherOperator, pageInput)).rejects.toMatchObject({ code: "invalid_cursor" });
    await expect(f.dispatch(query, r.operator, { ...pageInput, ...other.input })).rejects.toMatchObject({ code: "invalid_cursor" });
    const tampered = JSON.parse(Buffer.from(page.nextCursor, "base64url").toString("utf8"));
    const alteredSignature = { ...tampered, signature: tampered.signature + "junk" };
    await expect(f.dispatch(query, r.operator, { ...pageInput, cursor: Buffer.from(JSON.stringify(alteredSignature)).toString("base64url") })).rejects.toMatchObject({ code: "invalid_cursor" });
    const padded = page.nextCursor + "=";
    await expect(f.dispatch(query, r.operator, { ...pageInput, cursor: padded })).rejects.toMatchObject({ code: "invalid_cursor" });
    tampered.readSeq++;
    await expect(f.dispatch(query, r.operator, { ...pageInput, cursor: Buffer.from(JSON.stringify(tampered)).toString("base64url") })).rejects.toMatchObject({ code: "invalid_cursor" });
  });
});

test("rolls back the revision and idempotency receipt if audit insertion fails", async () => {
  await withEbAuthority(async f => {
    const r = await review(f, false);
    await f.driver.exec("CREATE TRIGGER reject_observation_event BEFORE INSERT ON events WHEN NEW.event_type='eb.review.observation.record' BEGIN SELECT RAISE(ABORT, 'synthesized audit failure'); END");
    await expect(f.dispatch(record, r.operator, r.request)).rejects.toMatchObject({ code: "internal_error" });
    expect((await f.dispatch(query, r.operator, r.input)).items).toEqual([]);
    expect((await f.driver.get("SELECT COUNT(*) AS total FROM eb_authority_requests WHERE request_id=?", r.request.requestId)).total).toBe(0);
    await f.driver.exec("DROP TRIGGER reject_observation_event");
    expect(await f.dispatch(record, r.operator, r.request)).toMatchObject({ revision: 1, status: "open" });
  });
});

test.each(["a", "审"])("paginates with a 768-character authenticated operator ID beginning with %s", async character => {
  await withEbAuthority(async f => {
    const r = await review(f, false);
    const operator = createPrincipal("operator", character.repeat(768), f.engagementId);
    const first = await f.dispatch(record, operator, r.request);
    const second = await f.dispatch(record, operator, { ...r.request, requestId: uuidv7() });
    const page = await f.dispatch(query, operator, { ...r.input, limit: 1 });
    expect(page.items[0]).toMatchObject(first);
    expect(typeof page.nextCursor).toBe("string");
    expect(page.nextCursor.length).toBeLessThanOrEqual(1024);
    const continuation = { ...r.input, limit: 1, cursor: page.nextCursor };
    await expect(f.dispatch(query, r.operator, continuation)).rejects.toMatchObject({ code: "invalid_cursor" });
    const next = await f.dispatch(query, operator, continuation);
    expect(next.items[0]).toMatchObject(second);
    expect(next.readSeq).toBe(page.readSeq);
    expect(next.nextCursor).toBeNull();
  });
});

test("rejects equivalent JSON reserializations of an observation cursor", async () => {
  await withEbAuthority(async f => {
    const r = await review(f, false);
    await f.dispatch(record, r.operator, r.request);
    await f.dispatch(record, r.operator, { ...r.request, requestId: uuidv7() });
    const page = await f.dispatch(query, r.operator, { ...r.input, limit: 1 });
    const raw = Buffer.from(page.nextCursor, "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    const equivalent = [
      " " + raw,
      JSON.stringify(Object.fromEntries(Object.entries(parsed).reverse())),
      raw.replace('"readSeq":', '"readSeq":0,"readSeq":'),
    ];
    for (const json of equivalent) {
      const cursor = Buffer.from(json).toString("base64url");
      await expect(f.dispatch(query, r.operator, { ...r.input, cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    }
  });
});
