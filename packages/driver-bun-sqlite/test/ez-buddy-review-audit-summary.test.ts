import { expect, test } from "bun:test";
import { auditTextCollector } from "../../core/dist/ez-buddy/audit-text-projection.js";
import { auditRedactor } from "../../core/dist/ez-buddy/audit-text-redaction.js";
import { AUTHORITY_CURSOR_KEY_FILE } from "../../core/dist/cursor-key.js";
import { redactText } from "../../core/dist/ez-buddy/reviews.js";
import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrincipal, registerTransportPrincipal, rotateContextCursorKey, uuidv7, validateContract } from "@taric/core";
import { createEbAssignment, ebDigest, prepareEbReport, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];

async function freeze(f: Fixture, options: {
  criteria?: string[];
  events?: Record<string, unknown>[];
  evidence?: string;
  evidenceMediaType?: string;
  evidenceChunkBytes?: number;
  reportText?: string;
} = {}) {
  const assignment = await createEbAssignment(f, { acceptanceCriteria: options.criteria ?? ["核对合成记录"] });
  const report = await prepareEbReport(f, { assignment, bytes: options.reportText ?? "合成报告正文", chunkBytes: 8 });
  const evidence = await uploadEbArtifact(f, report.sessionId, options.evidence ?? "合成证据", report.host, {
    mediaType: options.evidenceMediaType,
    chunkBytes: options.evidenceChunkBytes ?? (options.evidence !== undefined && options.evidence.length > 8192 ? 8192 : 8),
  });
  const events = options.events ?? [{ text: "合成历史" }];
  let previousHash: string | null = null;
  for (const [index, event] of events.entries()) {
    const result = await f.dispatch("eb.history.append", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main",
      sequence: index + 1, previousHash, event,
    });
    previousHash = result.hash;
  }
  const content = {
    ...report.content,
    checklistResults: [{ itemId: "criterion:1", conclusion: "已记录", evidenceRefs: [evidence.content_ref] }],
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
    historyWatermark: { sessionId: report.sessionId, branchId: "main", throughSequence: events.length },
  };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await f.dispatch("eb.report.accept", report.host, {
    ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: ebDigest(content),
  });
  const frozen = await f.dispatch("eb.review.freeze", f.host, {
    engagementId: f.engagementId, reviewCaseId: accepted.reviewCaseId, requestId: uuidv7(),
    expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark,
  });
  return {
    report, evidence, frozen,
    input: { engagementId: f.engagementId, reviewCaseId: accepted.reviewCaseId, snapshotRevision: frozen.snapshotRevision },
    operator: createPrincipal("operator", f.operator.id, f.engagementId),
  };
}

const query = "eb.review.audit-summary.query";
const prepare = "eb.review.audit-summary.prepare";
const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

async function markLegacySnapshot(f: Fixture, r: Awaited<ReturnType<typeof freeze>>, snapshotHash = r.frozen.snapshotHash) {
  await f.driver.run("INSERT INTO metadata(key,value) VALUES('legacy_authority_read_only','1')");
  const { seq } = await f.driver.get("SELECT MAX(commit_seq) AS seq FROM events");
  await f.driver.run("INSERT INTO eb_legacy_review_snapshots(engagement_id,review_case_id,snapshot_revision,snapshot_hash,verified_at_read_seq) VALUES(?,?,?,?,?)",
    r.input.engagementId, r.input.reviewCaseId, r.input.snapshotRevision, snapshotHash, seq);
  await f.driver.run("UPDATE events SET payload=json_remove(payload,'$.reviewCaseId','$.snapshotRevision','$.snapshotHash') WHERE event_type='eb.review.freeze'");
  return seq;
}

test("operators can browse the verified migrated snapshot with a distinct audit digest", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { evidence: "synthetic evidence ".repeat(300), evidenceChunkBytes: 4096 });
    const modern = await f.dispatch(query, r.operator, r.input);
    await f.dispatch("eb.review.audit-source.read", r.operator, { ...r.input, summaryDigest: modern.digest, sourceRef: r.evidence.content_ref });
    const verifiedAtReadSeq = await markLegacySnapshot(f, r);
    const result = await f.dispatch(query, r.operator, r.input);
    expect(result.policyVersion).toBe("review-audit-legacy/1");
    expect(result.source).toEqual({
      kind: "legacy_migrated", reviewCaseId: r.input.reviewCaseId, snapshotRevision: 1,
      snapshotHash: r.frozen.snapshotHash, verifiedAtReadSeq, sourceManifestDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
    expect(result.digest).not.toBe(modern.digest);
    const { digest, projectionDigest, ...body } = result;
    expect(digest).toBe(ebDigest({ source: body.source, policyVersion: body.policyVersion }));
    expect(projectionDigest).toBe(ebDigest(body));
    validateContract("ebAuditSummaryQuery", result);
    expect(() => validateContract("ebAuditSummary", result)).toThrow();
    expect(() => validateContract("ebAuditSummaryQuery", { ...result, policyVersion: modern.policyVersion })).toThrow();

    const browse = { ...r.input, summaryDigest: digest };
    const page = await f.dispatch("eb.review.audit-source.page", r.operator, browse);
    expect(page.items.find((item: { ref: string }) => item.ref === r.evidence.content_ref)).toMatchObject({ availability: "available" });
    const selection = { ...browse, sourceRef: r.evidence.content_ref };
    const first = await f.dispatch("eb.review.audit-source.read", r.operator, selection);
    expect(first.nextCursor).toBeTruthy();
    const another = createPrincipal("operator", "other-operator", f.engagementId);
    await expect(f.dispatch("eb.review.audit-source.read", another, { ...selection, cursor: first.nextCursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    const tail = await f.dispatch("eb.review.audit-source.read", r.operator, { ...selection, cursor: first.nextCursor });
    expect(first.text + tail.text).toBe("synthetic evidence ".repeat(300));
    expect(tail.nextCursor).toBeNull();
    await expect(f.dispatch("eb.review.audit-source.page", r.operator, { ...browse, summaryDigest: modern.digest })).rejects.toMatchObject({ code: "source_snapshot_changed" });
    await expect(f.dispatch("eb.review.audit-source.read", f.host, selection)).rejects.toMatchObject({ code: "authorization_error" });
    await f.driver.run("UPDATE artifact_catalog SET body=json_set(body,'$.content_status','expired') WHERE content_ref=?", r.evidence.content_ref);
    const expired = await f.dispatch(query, r.operator, r.input);
    expect(expired.digest).toBe(digest);
    expect(expired.projectionDigest).not.toBe(projectionDigest);
    expect(await f.dispatch("eb.review.audit-source.read", r.operator, { ...selection, cursor: first.nextCursor })).toEqual({
      availability: "expired", text: null, nextCursor: null,
    });
    expect(await f.driver.get("SELECT MAX(commit_seq) AS seq FROM events")).toEqual({ seq: verifiedAtReadSeq });
    expect((await f.driver.get("SELECT COUNT(*) AS count FROM eb_review_audit_summaries")).count).toBe(0);
  });
});

test("a migrated snapshot lacks the freeze proof required for audit summary prepare", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    const seq = await markLegacySnapshot(f, r);
    await expect(f.dispatch(prepare, r.operator, { ...r.input, requestId: uuidv7() })).rejects.toMatchObject({ code: "source_snapshot_changed" });
    expect(await f.driver.get("SELECT MAX(commit_seq) AS seq FROM events")).toEqual({ seq });
  });
});

test("a marker for a different snapshot hash cannot supply missing freeze proof", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    await markLegacySnapshot(f, r, `sha256:${"0".repeat(64)}`);
    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code: "source_snapshot_changed" });
  });
});

test("legacy provenance cannot override contradictory freeze metadata", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    await markLegacySnapshot(f, r);
    await f.driver.run(`UPDATE events SET payload=json_set(payload,'$.reviewCaseId',?,'$.snapshotRevision',?)
      WHERE event_type='eb.review.freeze'`, r.input.reviewCaseId, r.input.snapshotRevision);
    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code: "source_snapshot_changed" });
  });
});

test("legacy browsing requires an existing key to issue a continuation", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { evidence: "e".repeat(4200), evidenceChunkBytes: 4096 });
    await markLegacySnapshot(f, r);
    const result = await f.dispatch(query, r.operator, r.input);
    const selection = { ...r.input, summaryDigest: result.digest, sourceRef: r.evidence.content_ref };
    await expect(f.dispatch("eb.review.audit-source.read", r.operator, selection)).rejects.toMatchObject({ code: "invalid_cursor" });
    await expect(readFile(join(f.contentRoot, AUTHORITY_CURSOR_KEY_FILE))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("legacy browsing uses the separately provisioned cursor key directory", async () => {
  const keyRoot = await mkdtemp(join(tmpdir(), "taric-audit-keys-"));
  try {
    await withEbAuthority(async f => {
      const evidence = "e".repeat(4200);
      const r = await freeze(f, { evidence, evidenceChunkBytes: 4096 });
      rotateContextCursorKey(keyRoot, f.store.authorityId);
      await markLegacySnapshot(f, r);
      const { digest: summaryDigest } = await f.dispatch(query, r.operator, r.input);
      const selection = { ...r.input, summaryDigest, sourceRef: r.evidence.content_ref };
      const first = await f.dispatch("eb.review.audit-source.read", r.operator, selection);
      const tail = await f.dispatch("eb.review.audit-source.read", r.operator, { ...selection, cursor: first.nextCursor });
      expect(first.text + tail.text).toBe(evidence);
      await expect(readFile(join(f.contentRoot, AUTHORITY_CURSOR_KEY_FILE))).rejects.toMatchObject({ code: "ENOENT" });
    }, { legacyAuditCursorKeyRoot: keyRoot });
  } finally {
    await rm(keyRoot, { recursive: true, force: true });
  }
});

test("query returns a full approved projection and preserves authority state", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    const before = await f.driver.get("SELECT MAX(commit_seq) AS seq FROM events");
    const result = await f.dispatch(query, r.operator, r.input);
    expect(result).toMatchObject({
      source: { reviewCaseId: r.input.reviewCaseId, snapshotRevision: 1, snapshotHash: r.frozen.snapshotHash, sourceReadSeq: before.seq },
      policyVersion: "review-audit/1", inputBudgetBytes: 16384, view: "full", totalCount: 4, omittedCount: 0,
    });
    expect(result.rows[0].ref).toBe("criterion:1");
    expect(result.rows[0].revision).toBe("1");
    expect(result.rows[0].text).toContain("核对合成记录");
    expect(result.rows).toHaveLength(4);
    expect(result.rows.every((row: { hash: string }) => /^sha256:[a-f0-9]{64}$/.test(row.hash))).toBe(true);
    expect(result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref)).toMatchObject({ limitations: ["unknown"], text: "合成证据" });
    const { digest, projectionDigest, ...body } = result;
    expect(digest).toBe(ebDigest({ source: body.source, policyVersion: body.policyVersion }));
    expect(projectionDigest).toBe(ebDigest(body));
    expect(await f.driver.get("SELECT MAX(commit_seq) AS seq FROM events")).toEqual(before);
    expect((await f.driver.get("SELECT COUNT(*) AS count FROM eb_review_audit_summaries")).count).toBe(0);
  });
});

test("prepare and query agree on an ordered, bounded summary after concurrent retries and cold reopen", async () => {
  await withEbAuthority(async f => {
    const events = Array.from({ length: 256 }, (_, i) => ({
      text: `合成正文 ${i} ${"字".repeat(120)}`,
      capture: { state: i % 2 === 0 ? "preview_only" : "redacted" },
    }));
    const r = await freeze(f, { events });
    const long = await f.dispatch(query, r.operator, r.input);
    expect(long).toMatchObject({ view: "summary", totalCount: 259 });
    expect(long.rows[0].ref).toBe("criterion:1");
    expect(long.omittedCount).toBe(259 - long.rows.length);
    expect(long.omittedCount).toBeGreaterThan(0);
    expect(byteLength(long)).toBeLessThanOrEqual(16384);
    expect(long.rows.some((row: { limitations: string[] }) => row.limitations.includes("preview_only"))).toBe(true);
    expect(await f.dispatch(query, r.operator, r.input)).toEqual(long);
    const second = await f.secondConnection();
    const request = { ...r.input, requestId: uuidv7() };
    expect(await Promise.all([f.dispatch(prepare, r.operator, request), second.dispatch(prepare, r.operator, request)])).toEqual([long, long]);
    expect((await f.driver.get("SELECT COUNT(*) AS count FROM eb_review_audit_summaries")).count).toBe(1);
    await f.dispatch("eb.history.append", f.host, {
      engagementId: f.engagementId, sessionId: r.report.sessionId, branchId: "main", sequence: events.length + 1,
      requestId: uuidv7(), previousHash: ebDigest(events.at(-1)), event: { text: "冻结水位后的新增原文" },
    });
    await f.closeAndReopen();
    expect(await f.dispatch(query, r.operator, r.input)).toEqual(long);
    expect(f.dispatch(prepare, r.operator, { ...request, snapshotRevision: 2 })).rejects.toMatchObject({ code: "idempotency_conflict" });
  });
});

test("mandatory criteria over the reserve return paged without saving a summary", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { criteria: ["字".repeat(1600)] });
    const result = await f.dispatch(prepare, r.operator, { ...r.input, requestId: uuidv7() });
    expect(result).toMatchObject({ view: "paged", rows: [], totalCount: 4, omittedCount: 4, source: { reviewCaseId: r.input.reviewCaseId } });
    expect((await f.driver.get("SELECT COUNT(*) AS count FROM eb_review_audit_summaries")).count).toBe(0);
  });
});

test("the complete UTF-8 response switches view at 16384 bytes", async () => {
  let baseline = 0;
  await withEbAuthority(async f => {
    const r = await freeze(f, { events: [{ text: "文" }] });
    baseline = byteLength(await f.dispatch(query, r.operator, r.input));
  });
  for (const target of [16383, 16384, 16385]) {
    await withEbAuthority(async f => {
      const extra = target - baseline;
      const r = await freeze(f, { events: [{ text: "文".repeat(1 + Math.floor(extra / 3)) + "x".repeat(extra % 3) }] });
      const result = await f.dispatch(query, r.operator, r.input);
      expect(result.view).toBe(target <= 16384 ? "full" : "summary");
      if (target <= 16384) expect(byteLength(result)).toBe(target);
      else expect(byteLength(result)).toBeLessThanOrEqual(16384);
    });
  }
});

test.each([
  ["missing history tail", "DELETE FROM eb_history_segments WHERE sequence=2", "source_incomplete"],
  ["pending archive", "UPDATE eb_history_heads SET sequence=1", "archive_pending"],
  ["mismatching watermark", "UPDATE eb_history_heads SET head_hash='corrupt'", "source_snapshot_changed"],
  ["mismatching source digest", "UPDATE eb_history_segments SET body='{}' WHERE sequence=2", "source_snapshot_changed"],
])("%s fails closed without writing derived rows", async (_label, sql, code) => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { events: [{ text: "开始" }, { text: "结束" }] });
    await f.driver.run(sql);
    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code });
    await expect(f.dispatch(prepare, r.operator, { ...r.input, requestId: uuidv7() })).rejects.toMatchObject({ code });
    expect((await f.driver.get("SELECT COUNT(*) AS count FROM eb_review_audit_summaries")).count).toBe(0);
  });
});

test("cached rows require current operator scope and source visibility, including on request replay", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    const request = { ...r.input, requestId: uuidv7() };
    const prepared = await f.dispatch(prepare, r.operator, request);
    for (const other of [f.host, f.operator, createPrincipal("operator", f.operator.id, uuidv7()), registerTransportPrincipal({ role: "operator", id: f.operator.id, engagement_id: f.engagementId, capabilities: [], transport_verified: true })]) {
      await expect(f.dispatch(query, other, r.input)).rejects.toMatchObject({ code: "authorization_error" });
      await expect(f.dispatch(prepare, other, request)).rejects.toMatchObject({ code: "authorization_error" });
    }
    await f.driver.run("UPDATE artifact_catalog SET category='task_credential',body=json_set(body,'$.category','task_credential') WHERE content_ref=?", r.evidence.content_ref);
    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code: "source_acl_denied" });
    await expect(f.dispatch(prepare, r.operator, request)).rejects.toMatchObject({ code: "source_acl_denied" });
    expect(JSON.parse((await f.driver.get("SELECT body FROM eb_review_audit_summaries")).body)).toEqual(prepared);
  });
});

test("HTTP legacy omissions stay unknown and explicit capture limits control the approved projection", async () => {
  await withEbAuthority(async f => {
    const http = { version: "eb.http.evidence/1", request: { bodyHash: ebDigest("omitted") }, response: { text: "批准的响应" } };
    const r = await freeze(f, {
      events: [{ text: "unavailable", capture: { state: "not_collected" } }],
      evidence: JSON.stringify(http),
    });
    const summary = await f.dispatch(query, r.operator, r.input);
    expect(summary.rows.find((row: { ref: string }) => row.ref === r.evidence.content_ref)).toMatchObject({ text: "批准的响应", limitations: ["request_unknown", "unknown"] });
    expect(summary.rows.find((row: { ref: string }) => row.ref.startsWith("history:"))).toMatchObject({ text: null, limitations: ["not_collected"] });
  });
});

test("stored HTTP capture metadata is projected by the summary and source page", async () => {
  await withEbAuthority(async f => {
    const evidence = JSON.stringify({
      version: "eb.http.evidence/1",
      response: { status: 403, text: "合成回环正文" },
      capture: { body: "redacted_full", customResponseHeaders: "not_captured" },
    });
    const r = await freeze(f, { evidence, evidenceMediaType: "application/json" });
    const expected = {
      ref: r.evidence.content_ref, hash: r.evidence.content_hash, text: "合成回环正文",
      limitations: ["request_unknown", "redacted", "custom_response_headers_not_captured"],
    };
    const summary = await f.dispatch(query, r.operator, r.input);
    expect(summary.rows).toContainEqual(expect.objectContaining(expected));
    const page = await f.dispatch("eb.review.audit-source.page", r.operator, { ...r.input, summaryDigest: summary.digest });
    expect(page.items).toContainEqual(expect.objectContaining(expected));
  });
});

test("a missing HTTP request capture does not determine legacy response availability", async () => {
  await withEbAuthority(async f => {
    const evidence = JSON.stringify({
      version: "eb.http.evidence/1",
      request: { capture: { state: "not_collected" } },
      response: { bodyHash: ebDigest("合成响应") },
    });
    const r = await freeze(f, { evidence, evidenceMediaType: "application/json" });
    const summary = await f.dispatch(query, r.operator, r.input);
    const input = { ...r.input, summaryDigest: summary.digest };
    const page = await f.dispatch("eb.review.audit-source.page", r.operator, input);
    expect(page.items.find((row: { ref: string }) => row.ref === r.evidence.content_ref)).toMatchObject({
      availability: "unknown", text: null,
    });
    expect(await f.dispatch("eb.review.audit-source.read", r.operator, { ...input, sourceRef: r.evidence.content_ref })).toEqual({
      availability: "unknown", text: null, nextCursor: null,
    });
    expect(summary.rows.find((row: { ref: string }) => row.ref === r.evidence.content_ref)).toMatchObject({
      limitations: ["request_not_collected", "unknown"], text: null,
    });
    expect(page.items.find((row: { ref: string }) => row.ref === r.evidence.content_ref).limitations).toEqual(["request_not_collected", "unknown"]);
  });
});

test("cached text is suppressed after retention expires and the frozen audit digest remains verifiable", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    const request = { ...r.input, requestId: uuidv7() };
    const original = await f.dispatch(prepare, r.operator, request);
    await f.driver.run("UPDATE artifact_catalog SET body=json_set(body,'$.content_status','expired') WHERE content_ref=?", r.evidence.content_ref);
    const projected = await f.dispatch(query, r.operator, r.input);
    expect(projected.digest).toBe(original.digest);
    expect(projected.rows.find((row: { ref: string }) => row.ref === r.evidence.content_ref)).toMatchObject({
      availability: "expired", limitations: ["unknown", "expired"], text: null,
    });
    const { digest: _digest, projectionDigest, ...body } = projected;
    expect(projectionDigest).toBe(ebDigest(body));
    expect(byteLength(projected)).toBeLessThanOrEqual(16384);
    expect(await f.dispatch(prepare, r.operator, request)).toEqual(projected);
    expect(JSON.parse((await f.driver.get("SELECT body FROM eb_review_audit_summaries")).body)).toEqual(original);
  });
});

test("source browsing preserves frozen identity when an artifact tail is missing", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    const original = await f.dispatch(prepare, r.operator, { ...r.input, requestId: uuidv7() });
    const readPage = "eb.review.audit-source.page";
    const readBody = "eb.review.audit-source.read";
    const pageInput = { ...r.input, summaryDigest: original.digest };
    const bodyInput = { ...pageInput, sourceRef: r.evidence.content_ref };
    const cache = () => f.driver.all("SELECT * FROM eb_review_audit_summaries");
    const catalog = () => f.driver.get("SELECT body FROM artifact_catalog WHERE content_ref=?", r.evidence.content_ref);
    const before = await cache();
    const savedCatalog = await catalog();
    expect(JSON.parse(savedCatalog.body).content_status).toBe("available");
    const tail = await f.driver.get("SELECT relative_path FROM artifact_chunks WHERE content_ref=? ORDER BY ordinal DESC LIMIT 1", r.evidence.content_ref);
    const path = join(f.contentRoot, r.report.sessionId, tail.relative_path);
    const bytes = await readFile(path);
    await unlink(path);

    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code: "source_incomplete" });
    await expect(f.dispatch(prepare, r.operator, { ...r.input, requestId: uuidv7() })).rejects.toMatchObject({ code: "source_incomplete" });
    expect(await cache()).toEqual(before);
    const row = (await f.dispatch(readPage, r.operator, pageInput)).items.find(item => item.ref === r.evidence.content_ref);
    expect(row).toMatchObject({
      ref: r.evidence.content_ref, revision: String(r.evidence.version), hash: r.evidence.content_hash,
      availability: "unavailable", text: null, limitations: ["unavailable"],
    });
    expect(await f.dispatch(readBody, r.operator, bodyInput)).toEqual({ availability: "unavailable", text: null, nextCursor: null });
    expect(await catalog()).toEqual(savedCatalog);

    await writeFile(path, Buffer.alloc(bytes.length));
    for (const [operation, input] of [[readPage, pageInput], [readBody, bodyInput]] as const) {
      await expect(f.dispatch(operation, r.operator, input)).rejects.toMatchObject({ code: "source_snapshot_changed" });
    }

    await writeFile(path, bytes);
    expect(await f.dispatch(query, r.operator, r.input)).toEqual(original);
    expect(await f.dispatch(readBody, r.operator, bodyInput)).toEqual({ availability: "available", text: "合成证据", nextCursor: null });
    expect(await cache()).toEqual(before);
    expect(await catalog()).toEqual(savedCatalog);
  });
});

test("source browsing rejects artifact paths outside the bound session", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    const summary = await f.dispatch(query, r.operator, r.input);
    const pageInput = { ...r.input, summaryDigest: summary.digest };
    const bodyInput = { ...pageInput, sourceRef: r.evidence.content_ref };
    const tail = await f.driver.get("SELECT relative_path FROM artifact_chunks WHERE content_ref=? ORDER BY ordinal DESC LIMIT 1", r.evidence.content_ref);
    const path = join(f.contentRoot, r.report.sessionId, tail.relative_path);
    const outsideSession = join(f.contentRoot, "synthetic-outside-session");
    await writeFile(outsideSession, await readFile(path));
    await unlink(path);
    await symlink(outsideSession, path);

    await expect(f.dispatch("eb.review.audit-source.page", r.operator, pageInput)).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.review.audit-source.read", r.operator, bodyInput)).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("a same-session history commit between source reads aborts prepare atomically", async () => {
  await withEbAuthority(async f => {
    const event = { text: "冻结历史" };
    const r = await freeze(f, { events: [event] });
    const writer = await f.secondConnection();
    const read = f.store.readEzBuddyTransaction.bind(f.store);
    let insert = true;
    f.store.readEzBuddyTransaction = async (...args: Parameters<typeof read>) => {
      const result = await read(...args);
      if (insert) {
        insert = false;
        await writer.dispatch("eb.history.append", f.host, {
          engagementId: f.engagementId, sessionId: r.report.sessionId, branchId: "main",
          sequence: 2, previousHash: ebDigest(event), requestId: uuidv7(), event: { text: "新归档段" },
        });
      }
      return result;
    };
    await expect(f.dispatch(prepare, r.operator, { ...r.input, requestId: uuidv7() })).rejects.toMatchObject({ code: "source_snapshot_changed" });
    expect((await f.driver.get("SELECT COUNT(*) AS count FROM eb_review_audit_summaries")).count).toBe(0);
    expect((await f.driver.get("SELECT sequence FROM eb_history_heads WHERE session_id=?", r.report.sessionId)).sequence).toBe(2);
    expect((await f.dispatch(query, r.operator, r.input)).totalCount).toBe(4);
  });
});

test("uncached summary identity survives retention changes and each visible body is independently verifiable", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    const original = await f.dispatch(query, r.operator, r.input);
    await f.driver.run("UPDATE artifact_catalog SET body=json_set(body,'$.content_status','expired') WHERE content_ref=?", r.evidence.content_ref);
    const projected = await f.dispatch(query, r.operator, r.input);
    expect(projected.source).toEqual(original.source);
    expect(projected.digest).toBe(original.digest);
    expect(projected.projectionDigest).not.toBe(original.projectionDigest);
    const { digest: _digest, projectionDigest, ...body } = projected;
    expect(projectionDigest).toBe(ebDigest(body));
    expect(projected.rows.find((row: { ref: string }) => row.ref === r.evidence.content_ref)).toMatchObject({ availability: "expired", text: null });
    expect((await f.driver.get("SELECT COUNT(*) AS count FROM eb_review_audit_summaries")).count).toBe(0);
  });
});

test("prepare after known unavailability saves a checked body and binds the request ID across recovery", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    await f.driver.run("UPDATE artifact_catalog SET body=json_set(body,'$.content_status','unavailable') WHERE content_ref=?", r.evidence.content_ref);
    const request = { ...r.input, requestId: uuidv7() };
    const prepared = await f.dispatch(prepare, r.operator, request);
    expect(prepared.view).toBe("full");
    const saved = await f.driver.get("SELECT * FROM eb_review_audit_summaries");
    expect(saved).toBeDefined();
    expect(saved.body_checksum).toBe(ebDigest(prepared));
    expect((await f.driver.get("SELECT operation FROM eb_authority_requests WHERE request_id=?", request.requestId)).operation).toBe(prepare);
    await expect(f.dispatch(prepare, r.operator, { ...request, snapshotRevision: 2 })).rejects.toMatchObject({ code: "idempotency_conflict" });

    await f.driver.run("UPDATE artifact_catalog SET body=json_set(body,'$.content_status','available') WHERE content_ref=?", r.evidence.content_ref);
    const recovered = await f.dispatch(query, r.operator, r.input);
    expect(recovered.digest).toBe(prepared.digest);
    expect(recovered.projectionDigest).not.toBe(prepared.projectionDigest);
    const row = recovered.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row.text).toBe("合成证据");
    expect(row.availability).toBeUndefined();
    expect(await f.dispatch(prepare, r.operator, request)).toEqual(recovered);
    expect(await f.driver.get("SELECT * FROM eb_review_audit_summaries")).toEqual(saved);

    await f.driver.run("UPDATE eb_review_audit_summaries SET body=json_set(body,'$.rows[0].text','tampered')");
    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code: "source_snapshot_changed" });
  });
});

test.each(["paged", "cached"] as const)("%s checks the complete large artifact before returning a bounded response", async mode => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { evidence: "可见前缀" + "A".repeat(96 * 1024), ...(mode === "paged" ? { criteria: ["文".repeat(1500)] } : {}) });
    if (mode === "cached") await f.dispatch(prepare, r.operator, { ...r.input, requestId: uuidv7() });
    const summary = await f.dispatch(query, r.operator, r.input);
    expect(summary.view).toBe(mode === "paged" ? "paged" : "summary");
    expect(byteLength(summary)).toBeLessThanOrEqual(16384);
    if (mode === "cached") {
      const row = summary.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
      expect(row.text).toMatch(/^可见前缀.*…$/);
      expect(Buffer.byteLength(row.text, "utf8")).toBeLessThanOrEqual(256);
    }
    const tail = await f.driver.get("SELECT relative_path FROM artifact_chunks WHERE content_ref=? ORDER BY ordinal DESC LIMIT 1", r.evidence.content_ref);
    await unlink(join(f.contentRoot, r.report.sessionId, tail.relative_path));
    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code: "source_incomplete" });
  });
});

test("oversized HTTP evidence keeps capture limits that follow the response text", async () => {
  await withEbAuthority(async f => {
    const evidence = JSON.stringify({
      version: "eb.http.evidence/1",
      request: { text: "未采集正文", capture: { state: "not_collected" } },
      response: { text: "合成响应" + "文".repeat(20_000), capture: { state: "redacted" } },
    });
    const r = await freeze(f, { evidence });
    const summary = await f.dispatch(query, r.operator, r.input);
    expect(summary.view).toBe("summary");
    const row = summary.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row.limitations).toEqual(["request_not_collected", "redacted", "summary_excerpt"]);
    expect(row.text).toMatch(/^合成响应.*…$/);
    expect(Buffer.byteLength(row.text, "utf8")).toBeLessThanOrEqual(256);
    expect(JSON.stringify(summary)).not.toContain("未采集正文");
  });
});

test("streamed HTTP projection handles split UTF-8 and suppresses a late not_collected field", async () => {
  await withEbAuthority(async f => {
    const version = '{"version":"eb.http.evidence/1","response":{"text":"';
    const padding = " ".repeat((7 - Buffer.byteLength(version) % 8 + 8) % 8);
    const start = version + padding + "汉字🙂";
    const r = await freeze(f, { evidence: start + '","capture":{"state":"redacted"}}}' });
    const rows = (await f.dispatch(query, r.operator, r.input)).rows;
    expect(rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref).text).toBe(padding + "汉字🙂");

    const uncollected = await freeze(f, { evidence: start + "文".repeat(10_000) + '","capture":{"state":"not_collected"}}}' });
    const summary = await f.dispatch(query, uncollected.operator, uncollected.input);
    const row = summary.rows.find((item: { ref: string }) => item.ref === uncollected.evidence.content_ref);
    expect(row.text).toBeNull();
    expect(row.limitations).toEqual(["request_unknown", "not_collected"]);
  });
});

test("bounded history projections stop before tool arguments and suppress cut-off sensitive text", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f, {
      events: [{ message: { content: [
        { type: "toolCall", arguments: { harmlessMarker: "不应进入正文" } },
        { type: "text", text: '正文\npassword="' + "合成占位".repeat(8000) + '"' },
      ] } }],
    });
    const result = await f.dispatch(query, r.operator, r.input);
    const row = result.rows.find((item: { ref: string }) => item.ref.startsWith("history:"));
    expect(row.text).toBe('正文\npassword="[已脱敏]"');
    expect(row.limitations).toContain("redacted");
    expect(JSON.stringify(result)).not.toContain("不应进入正文");
    expect(JSON.stringify(result)).not.toContain("合成占位");
  });
});

test("unknown JSON does not disclose a partial or unapproved structure", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { evidence: '{"text":"不应进入正文","kind":"其他结构"}' });
    const result = await f.dispatch(query, r.operator, r.input);
    const row = result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row.text).toBeNull();
    expect(row.limitations).toEqual(["unknown"]);
  });
});

test("approved checklist bytes determine reserve usage after masking a long quoted value", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { criteria: ['核对 password="' + "合成占位".repeat(1600) + '" 然后核对可见尾项'] });
    const result = await f.dispatch(query, r.operator, r.input);
    expect(result.view).toBe("full");
    expect(result.rows[0].limitations).toEqual(["redacted"]);
    expect(JSON.parse(result.rows[0].text).requirement).toBe('核对 password="[已脱敏]" 然后核对可见尾项');
    expect(JSON.stringify(result)).not.toContain("合成占位");
  });
});

test("streamed redaction keeps approved text after sensitive headers and escaped quoted values", async () => {
  await withEbAuthority(async f => {
    const secret = "合成占位".repeat(6400);
    const padding = " ".repeat((8190 - Buffer.byteLength("正文一\n")) % 8192);
    const evidence = "正文一\n" + padding + "Authorization: Bearer " + secret +
      '\r\npassword = "' + secret + '\\"合成不可见" 可见尾项; token=' + secret + ';结束' +
      "\nreauthorization: 占位 可见尾项";
    const r = await freeze(f, { evidence });
    const result = await f.dispatch(query, r.operator, r.input);
    expect(result.view).toBe("full");
    const row = result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row.text).toBe('正文一\n' + padding + 'Authorization: "[已脱敏]"\r\npassword = "[已脱敏]" 可见尾项; token="[已脱敏]";结束\nreauthorization: "[已脱敏]" 可见尾项');
    expect(row.limitations).toEqual(["unknown", "redacted"]);
    expect(JSON.stringify(result)).not.toContain("合成不可见");
    expect(JSON.stringify(result)).not.toContain("合成占位");
  });
});

test("Markdown and brace-prefixed plain-text artifacts retain their approved text", async () => {
  await withEbAuthority(async f => {
    const reportText = "[1](notes) 可见的报告正文";
    const evidence = "{note} 可见的证据正文";
    const r = await freeze(f, { reportText, evidence });
    const result = await f.dispatch(query, r.operator, r.input);
    expect(result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref).text).toBe(evidence);
    expect(result.rows.find((item: { ref: string }) => item.ref === r.report.artifact.content_ref).text).toBe(reportText);
  });
});

test.each([
  ['["引号标签"](notes) 可见正文', '{note "引号"} 可见正文'],
  ['[' + "x".repeat(520) + '](notes) 可见正文', '{' + "文".repeat(190) + '} 可见正文'],
])("malformed JSON candidates preserve ordinary plain text", async (reportText, evidence) => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { reportText, evidence });
    const result = await f.dispatch(query, r.operator, r.input);
    expect(result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref).text).toBe(evidence);
    expect(result.rows.find((item: { ref: string }) => item.ref === r.report.artifact.content_ref).text).toBe(reportText);
  });
});

const ordinaryNotesWithExamples = [
  ["text/markdown", "[Setup](#setup) 示例对象 {}"],
  ["text/plain", '{note} 列出 {"format":"text"} 示例'],
  ["text/markdown", '["版本"](notes) 说明 eb.http.evidence/1'],
] as const;

test.each(ordinaryNotesWithExamples)("ordinary %s notes retain examples after a bracket or brace prefix", async (evidenceMediaType, evidence) => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { evidence, evidenceMediaType });
    const result = await f.dispatch(query, r.operator, r.input);
    const row = result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row).toMatchObject({ limitations: ["unknown"], text: evidence });
  });
});

test.each(["text/markdown", "text/plain", "application/json"])("HTTP capture state controls projection for %s", async evidenceMediaType => {
  await withEbAuthority(async f => {
    const evidence = JSON.stringify({
      version: "eb.http.evidence/1",
      request: { text: "不可呈现的请求占位", capture: { state: "not_collected" } },
      response: { text: "不可呈现的响应占位", capture: { state: "not_collected" } },
    });
    const r = await freeze(f, { evidence, evidenceMediaType });
    const result = await f.dispatch(query, r.operator, r.input);
    const row = result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row).toMatchObject({ limitations: ["request_not_collected", "not_collected"], text: null });
    expect(JSON.stringify(row)).not.toContain("不可呈现");
  });
});

const malformedCapture = JSON.stringify({
  version: "eb.http.evidence/1",
  request: { text: "合成请求正文", capture: { state: "not_collected" } },
  response: { text: "合成响应正文", capture: { state: "not_collected" } },
});

test.each(["text/plain", "text/markdown"].flatMap(mediaType =>
  [",", "/* saved capture */"].map(prefix => [mediaType, prefix] as const),
))("malformed %s capture with first-member prefix %s withholds body text", async (evidenceMediaType, prefix) => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { evidence: "{" + prefix + malformedCapture.slice(1), evidenceMediaType, evidenceChunkBytes: 8 });
    const result = await f.dispatch(query, r.operator, r.input);
    expect(result.rows.find((row: { ref: string }) => row.ref === r.evidence.content_ref)).toMatchObject({
      limitations: ["unknown"], text: null,
    });
    const input = { ...r.input, summaryDigest: result.digest };
    const page = await f.dispatch("eb.review.audit-source.page", r.operator, input);
    expect(page.items.find((row: { ref: string }) => row.ref === r.evidence.content_ref)).toMatchObject({
      availability: "unknown", text: null,
    });
    expect(await f.dispatch("eb.review.audit-source.read", r.operator, { ...input, sourceRef: r.evidence.content_ref })).toEqual({
      availability: "unknown", text: null, nextCursor: null,
    });
  });
});

test("source continuations verify the whole artifact and bind the reader, source and manifest", async () => {
  await withEbAuthority(async f => {
    const evidence = "界".repeat(2200);
    const r = await freeze(f, { evidence, evidenceChunkBytes: 4096, events: Array.from({ length: 20 }, (_, i) => ({ text: `合成记录 ${i}` })) });
    const summary = await f.dispatch(query, r.operator, r.input);
    const input = { ...r.input, summaryDigest: summary.digest };
    const page = await f.dispatch("eb.review.audit-source.page", r.operator, input);
    expect(page.nextCursor).toBeString();
    expect(page.items[0].ref).toBe("criterion:1");
    const continuation = { ...input, cursor: page.nextCursor };
    const secondPage = await f.dispatch("eb.review.audit-source.page", r.operator, continuation);
    expect(secondPage.items.length).toBe(7);
    expect(secondPage.items.every((item: { ref: string }) => !page.items.some((previous: { ref: string }) => previous.ref === item.ref))).toBe(true);
    expect(secondPage.nextCursor).toBeNull();
    await f.closeAndReopen();
    expect(await f.dispatch("eb.review.audit-source.page", r.operator, continuation)).toEqual(secondPage);
    for (const actor of [f.host, f.operator]) {
      await expect(f.dispatch("eb.review.audit-source.page", actor, input)).rejects.toMatchObject({ code: "authorization_error" });
      await expect(f.dispatch("eb.review.audit-source.read", actor, { ...input, sourceRef: r.evidence.content_ref })).rejects.toMatchObject({ code: "authorization_error" });
    }
    for (const field of [{ offset: 0 }, { length: 8192 }, { path: "internal" }, { version: 2 }, { sessionId: r.report.sessionId }]) {
      await expect(f.dispatch("eb.review.audit-source.read", r.operator, { ...input, sourceRef: r.evidence.content_ref, ...field })).rejects.toMatchObject({ code: "validation_error" });
    }
    const body = { ...input, sourceRef: r.evidence.content_ref };
    const first = await f.dispatch("eb.review.audit-source.read", r.operator, body);
    expect(first.nextCursor).toBeString();
    expect(Buffer.byteLength(first.text, "utf8")).toBeLessThanOrEqual(4096);
    const second = await f.dispatch("eb.review.audit-source.read", r.operator, { ...body, cursor: first.nextCursor });
    expect(first.text + second.text).toBe(evidence);
    expect(second.nextCursor).toBeNull();
    const another = createPrincipal("operator", "另一个测试操作员", f.engagementId, ["operator", "read"]);
    registerTransportPrincipal(another);
    await expect(f.dispatch("eb.review.audit-source.page", another, { ...input, cursor: page.nextCursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    for (const cursor of [page.nextCursor, first.nextCursor + "a"]) {
      await expect(f.dispatch("eb.review.audit-source.read", r.operator, { ...body, cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    }
    await expect(f.dispatch("eb.review.audit-source.read", r.operator, { ...body, sourceRef: r.evidence.content_ref.replace(/@v1$/, "@v2") })).rejects.toMatchObject({ code: "source_snapshot_changed" });
    await expect(f.dispatch("eb.review.audit-source.page", r.operator, { ...input, summaryDigest: "sha256:" + "0".repeat(64) })).rejects.toMatchObject({ code: "source_snapshot_changed" });

    const tail = await f.driver.get("SELECT relative_path FROM artifact_chunks WHERE content_ref=? ORDER BY ordinal DESC LIMIT 1", r.evidence.content_ref);
    await unlink(join(f.contentRoot, r.report.sessionId, tail.relative_path));
    const unavailable = { availability: "unavailable", text: null, nextCursor: null };
    expect(await f.dispatch("eb.review.audit-source.read", r.operator, body)).toEqual(unavailable);
    expect(await f.dispatch("eb.review.audit-source.read", r.operator, { ...body, cursor: first.nextCursor })).toEqual(unavailable);
  });
});

test("oversized body pages return a bounded UTF-8 continuation, including JSON escape overhead", async () => {
  await withEbAuthority(async f => {
    const beginning = "\u0001".repeat(5000);
    const evidence = beginning + "合成".repeat(175000);
    const r = await freeze(f, { evidence, evidenceChunkBytes: 8192 });
    const summary = await f.dispatch(query, r.operator, r.input);
    const request = { ...r.input, summaryDigest: summary.digest, sourceRef: r.evidence.content_ref };
    const first = await f.dispatch("eb.review.audit-source.read", r.operator, request);
    expect(first.availability).toBe("available");
    expect(first.nextCursor).toBeString();
    expect(byteLength(first)).toBeLessThanOrEqual(16384);
    expect(Buffer.byteLength(first.text, "utf8")).toBeLessThanOrEqual(4096);
    const second = await f.dispatch("eb.review.audit-source.read", r.operator, { ...request, cursor: first.nextCursor });
    expect(second.availability).toBe("available");
    expect(second.nextCursor).toBeString();
    expect(byteLength(second)).toBeLessThanOrEqual(16384);
    expect(evidence.startsWith(first.text + second.text)).toBe(true);
  });
});

test.each(["text/plain", "text/markdown", "application/json"].flatMap(mediaType =>
  [8, 8192].flatMap(chunkBytes => [
    [mediaType, chunkBytes, "missing closing brace", malformedCapture.slice(0, -1)],
    [mediaType, chunkBytes, "trailing annotation", malformedCapture + " synthetic annotation"],
  ] as const),
))("malformed HTTP capture in %s with %i-byte pages and %s retains only its source identity", async (evidenceMediaType, evidenceChunkBytes, _syntaxError, evidence) => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { evidence, evidenceMediaType, evidenceChunkBytes });
    const result = await f.dispatch(query, r.operator, r.input);
    const row = result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row).toMatchObject({ hash: r.evidence.content_hash, limitations: ["unknown"], text: null });
  });
});

test.each([
  '{       "other":"合成结构正文"} annotation',
  '[0, {"text":"合成结构正文","capture":{"state":"not_collected"}}] annotation',
  '{version: "eb.http.evidence/1", response: {text: "合成响应正文", capture: {state: "not_collected"}}}',
])("invalid object-like text remains hidden after parsing fails", async evidence => {
  await withEbAuthority(async f => {
    const r = await freeze(f, { evidence });
    const result = await f.dispatch(query, r.operator, r.input);
    const row = result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row).toMatchObject({ limitations: ["unknown"], text: null });
  });
});

test("the initial artifact syntax determines fallback across every split of the input", () => {
  const hidden = [
    malformedCapture.slice(0, -1),
    malformedCapture + " annotation",
    '[0, ' + malformedCapture + '] annotation',
    '[0 ' + malformedCapture + ']',
    '{       "other":"合成结构正文"} annotation',
    '{version: "eb.http.evidence/1", response: {text: "合成响应正文", capture: {state: "not_collected"}}}',
  ];
  const fixtures = [
    ...ordinaryNotesWithExamples.map(([mediaType, text]) => ({ mediaType, input: text, text })),
    ...["text/plain", "text/markdown", "application/json"].flatMap(mediaType => hidden.map(input => ({ mediaType, input, text: null }))),
  ];
  for (const { mediaType, input, text } of fixtures) {
    const bytes = Buffer.from(input);
    for (let split = 0; split <= bytes.length; split++) {
      const collector = auditTextCollector(4096, mediaType);
      collector.write(bytes.subarray(0, split));
      collector.write(bytes.subarray(split));
      expect(collector.finish().raw?.text ?? null).toBe(text);
    }
  }
});

test("Unicode line separators introduce full header redaction in archived artifacts", async () => {
  await withEbAuthority(async f => {
    const evidence = "可见前段\u2028Authorization: Bearer 合成不可见一\r\n可见中段\u2029\tCookie: first=公开占位; second=合成不可见二\r可见尾项";
    const r = await freeze(f, { evidence });
    const result = await f.dispatch(query, r.operator, r.input);
    const row = result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row.text).toBe('可见前段\u2028Authorization: "[已脱敏]"\r\n可见中段\u2029\tCookie: "[已脱敏]"\r可见尾项');
    expect(row.limitations).toEqual(["unknown", "redacted"]);
    expect(JSON.stringify(row)).not.toContain("合成不可见");
  });
});

test("bounded redaction agrees with the existing header and assignment rules across chunk splits", () => {
  const inputs = [
    ...["\r", "\n", "\r\n", "\u2028", "\u2029"].flatMap(line => [
      '首段' + line + ' Authorization: Bearer 合成占位; 其余值\r\n可见尾段',
      '首段' + line + '\tCOOKIE \t: first=合成占位; second=合成占位\r可见尾段',
    ]),
    '前缀 token=合成占位; "password" : "合成 值" 后段',
    "前缀 'secret' = '合成 值' 后段\nreauthorization: 合成占位 可见尾段",
    'Authorization:\t\r\n可见尾段',
    '首段\u2028Authorization: Bearer 合成占位\u2029仍属头正文\r结束',
  ];
  for (const input of inputs) {
    for (let split = 0; split <= input.length; split++) {
      const redactor = auditRedactor(4096);
      redactor.write(input.slice(0, split));
      redactor.write(input.slice(split));
      expect(redactor.finish().text).toBe(redactText(input));
    }
  }
});

test("redacts credential assignments and sensitive header values across chunk splits", () => {
  const cases = [
    ['"api_key" = "synthetic api value" visible', '"api_key" = "[已脱敏]" visible'],
    ['credentials=synthetic-value visible', 'credentials="[已脱敏]" visible'],
    ['private-key=synthetic-value visible', 'private-key="[已脱敏]" visible'],
    ['connection_string=synthetic-value visible', 'connection_string="[已脱敏]" visible'],
    ['\tProxy-Authorization: Bearer synthetic-value\nvisible', '\tProxy-Authorization: "[已脱敏]"\nvisible'],
    ['Set-Cookie: synthetic=one; second=two\r\nvisible', 'Set-Cookie: "[已脱敏]"\r\nvisible'],
    ['X-API-Key: first part of synthetic value\nvisible', 'X-API-Key: "[已脱敏]"\nvisible'],
  ];
  for (const [input, expected] of cases) {
    for (let split = 0; split <= input.length; split++) {
      const redactor = auditRedactor(4096);
      redactor.write(input.slice(0, split));
      redactor.write(input.slice(split));
      expect(redactor.finish()).toEqual({ text: expected, truncated: false, redacted: true });
    }
  }
});

test("structured payloads beyond the parser depth remain hidden", async () => {
  await withEbAuthority(async f => {
    let nested: unknown = "不可呈现的深层结构";
    for (let depth = 0; depth < 80; depth++) nested = [nested];
    const r = await freeze(f, { evidence: JSON.stringify({ nested, capture: { state: "not_collected" } }) });
    const result = await f.dispatch(query, r.operator, r.input);
    const row = result.rows.find((item: { ref: string }) => item.ref === r.evidence.content_ref);
    expect(row).toMatchObject({ limitations: ["unknown"], text: null });
    expect(JSON.stringify(row)).not.toContain("不可呈现");
  });
});
