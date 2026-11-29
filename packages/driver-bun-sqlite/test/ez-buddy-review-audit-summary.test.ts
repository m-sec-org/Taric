import { expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { createPrincipal, registerTransportPrincipal, uuidv7 } from "@taric/core";
import { createEbAssignment, ebDigest, prepareEbReport, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];

async function freeze(f: Fixture, options: {
  criteria?: string[];
  events?: Record<string, unknown>[];
  evidence?: string;
  reportText?: string;
} = {}) {
  const assignment = await createEbAssignment(f, { acceptanceCriteria: options.criteria ?? ["核对合成记录"] });
  const report = await prepareEbReport(f, { assignment, bytes: options.reportText ?? "合成报告正文", chunkBytes: 8 });
  const evidence = await uploadEbArtifact(f, report.sessionId, options.evidence ?? "合成证据", report.host, { chunkBytes: options.evidence !== undefined && options.evidence.length > 8192 ? 8192 : 8 });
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
    expect(summary.rows.find((row: { ref: string }) => row.ref === r.evidence.content_ref)).toMatchObject({ text: "批准的响应", limitations: ["unknown"] });
    expect(summary.rows.find((row: { ref: string }) => row.ref.startsWith("history:"))).toMatchObject({ text: null, limitations: ["not_collected"] });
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

test("a missing artifact tail invalidates even a prepared summary", async () => {
  await withEbAuthority(async f => {
    const r = await freeze(f);
    await f.dispatch(prepare, r.operator, { ...r.input, requestId: uuidv7() });
    const tail = await f.driver.get("SELECT relative_path FROM artifact_chunks WHERE content_ref=? ORDER BY ordinal DESC LIMIT 1", r.evidence.content_ref);
    await unlink(join(f.contentRoot, r.report.sessionId, tail.relative_path));
    await expect(f.dispatch(query, r.operator, r.input)).rejects.toMatchObject({ code: "source_incomplete" });
    expect((await f.driver.get("SELECT COUNT(*) AS count FROM eb_review_audit_summaries")).count).toBe(1);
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
    expect(row.limitations).toEqual(["not_collected", "redacted", "summary_excerpt"]);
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
    expect(row.limitations).toEqual(["unknown", "not_collected"]);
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
