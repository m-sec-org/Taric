import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { uuidv7 } from "@taric/core";
import { prepareEbReport, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];
const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function recall(f: Fixture, host: Parameters<typeof f.dispatch>[1], sessionId: string, artifactRef: string, page: { offset?: number; length?: number; cursor?: string }) {
  return f.dispatch("eb.history.recall", host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId, artifactRef, ...page });
}

test("recall pages reassemble the full execution history artifact with hash and bounded pages", async () => {
  await withEbAuthority(async f => {
    const report = await prepareEbReport(f);
    const payload = Buffer.from(`${"回环证据正文".repeat(6000)}尾部`, "utf8");
    expect(payload.length).toBeGreaterThan(64 * 1024);
    const artifact = await uploadEbArtifact(f, report.sessionId, payload.toString("utf8"), report.host, { history_content_class: "execution_history", chunkBytes: 12288 });
    const artifactRef = String(artifact.content_ref);
    const chunks: Buffer[] = [];
    let cursor: string | undefined;
    let offset = 0;
    let pages = 0;
    do {
      const page = await recall(f, report.host, report.sessionId, artifactRef, { offset, length: 16384, ...(cursor ? { cursor } : {}) });
      pages += 1;
      expect(page.availability).toBe("available");
      expect(page.disposition).toBe("active");
      expect(page.totalBytes).toBe(payload.length);
      expect(page.byteLength).toBeLessThanOrEqual(16384);
      expect(page.offset).toBe(offset);
      expect(page.contentHash).toBe(artifact.content_hash);
      const chunk = Buffer.from(String(page.data), "base64");
      expect(chunk.length).toBe(page.byteLength);
      chunks.push(chunk);
      offset += chunk.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(pages).toBeGreaterThanOrEqual(5);
    const assembled = Buffer.concat(chunks);
    expect(assembled.length).toBe(payload.length);
    expect(sha256(assembled)).toBe(artifact.content_hash);
  });
});

test("recall rejects forged artifact references, foreign sessions and unsafe paging", async () => {
  await withEbAuthority(async f => {
    const report = await prepareEbReport(f);
    const payload = Buffer.from(`${"拒绝正文".repeat(2000)}尾部`, "utf8");
    const artifact = await uploadEbArtifact(f, report.sessionId, payload.toString("utf8"), report.host, { history_content_class: "execution_history" });
    const artifactRef = String(artifact.content_ref);
    await expect(recall(f, report.host, report.sessionId, `${artifactRef}伪造`, { offset: 0, length: 16 })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.history.recall", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "会话:不属于本执行", artifactRef, offset: 0, length: 16 })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.history.recall", report.host, { engagementId: "01900000-0000-7000-8000-000000000001", requestId: uuidv7(), sessionId: report.sessionId, artifactRef, offset: 0, length: 16 })).rejects.toMatchObject({ code: "authorization_error" });
    const first = await recall(f, report.host, report.sessionId, artifactRef, { offset: 0, length: 16384 });
    expect(first.nextCursor).toBeTruthy();
    await expect(recall(f, report.host, report.sessionId, artifactRef, { offset: 4, length: 16384, cursor: String(first.nextCursor) })).rejects.toMatchObject({ code: "invalid_cursor" });
    await expect(recall(f, report.host, report.sessionId, artifactRef, { offset: 0, length: 16385 })).rejects.toMatchObject({ code: "validation_error" });
  });
});

test("operator revocation makes the next recall page fail immediately", async () => {
  await withEbAuthority(async f => {
    const report = await prepareEbReport(f);
    const payload = Buffer.from(`${"撤销正文".repeat(6000)}尾部`, "utf8");
    const artifact = await uploadEbArtifact(f, report.sessionId, payload.toString("utf8"), report.host, { history_content_class: "execution_history" });
    const artifactRef = String(artifact.content_ref);
    const first = await recall(f, report.host, report.sessionId, artifactRef, { offset: 0, length: 16384 });
    expect(first.nextCursor).toBeTruthy();
    const revoked = await f.dispatch("eb.history.disposition", f.operator, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, action: "revoke" });
    expect(revoked).toMatchObject({ sessionId: report.sessionId, disposition: "revoked", principalId: report.host.id });
    await expect(recall(f, report.host, report.sessionId, artifactRef, { offset: 16384, length: 16384, cursor: String(first.nextCursor) })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("offline index keeps reads complete but explicitly incomplete and never fabricates empty searches", async () => {
  await withEbAuthority(async f => {
    const report = await prepareEbReport(f);
    const payload = Buffer.from(`${"离线索引正文".repeat(4000)}尾部`, "utf8");
    const artifact = await uploadEbArtifact(f, report.sessionId, payload.toString("utf8"), report.host, { history_content_class: "execution_history" });
    const artifactRef = String(artifact.content_ref);
    await f.driver.run("UPDATE artifact_history_watermarks SET index_status='unavailable' WHERE engagement_id=? AND session_id=?", f.engagementId, report.sessionId);
    const page = await recall(f, report.host, report.sessionId, artifactRef, { offset: 0, length: 16384 });
    expect(page.availability).toBe("available");
    expect(page.byteLength).toBe(16384);
    expect(page.incomplete).toBe(true);
    expect(page.indexStatus).toBe("unavailable");
    const search = await f.dispatch("eb.history.search", report.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, query: "离线索引正文" });
    expect(search.complete).toBe(false);
    expect(search.incomplete).toBe(true);
    expect(search.indexStatus).toBe("unavailable");
    expect(Array.isArray(search.items)).toBe(true);
  });
});

test("history search returns authority event and artifact bound candidates", async () => {
  await withEbAuthority(async f => {
    const report = await prepareEbReport(f);
    const marker = "唯一召回标记词组";
    const artifact = await uploadEbArtifact(f, report.sessionId, `前文 ${marker} 后文`, report.host, { history_content_class: "execution_history" });
    const search = await f.dispatch("eb.history.search", report.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, query: marker });
    expect(search.complete).toBe(true);
    expect(search.incomplete).toBe(false);
    const item = (search.items as Array<Record<string, unknown>>).find(candidate => candidate.artifactRef === artifact.content_ref);
    expect(item).toBeTruthy();
    expect(typeof item!.eventId).toBe("string");
    expect(String(item!.snippet)).toContain(marker);
    expect(search.items.length).toBe(1);
  });
});
