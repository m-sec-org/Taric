import test from "node:test";
import assert from "node:assert/strict";
import { digest, uuidv7 } from "@taric/core";
import { withEbAuthority, createEbAssignment } from "../../core/test/helpers/ez-buddy.mjs";

test("连续历史原文按 previousHash 推进水位并支持幂等重放", async () => {
  await withEbAuthority(async (f) => {
    await createEbAssignment(f);
    const first = await f.dispatch("eb.history.append", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "授权正文", branchId: "main", sequence: 1, previousHash: null, event: { role: "user", text: "开始" } });
    assert.equal(first.sequence, 1);
    assert.equal(first.watermark, 1);
    assert.equal(first.sourceRef.hash, first.hash);
    const secondRequest = { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "授权正文", branchId: "main", sequence: 2, previousHash: first.hash, event: { role: "assistant", text: "继续" } };
    const second = await f.dispatch("eb.history.append", f.host, secondRequest);
    assert.equal(second.watermark, 2);
    const replay = await f.dispatch("eb.history.append", f.host, secondRequest);
    assert.deepEqual(replay, second);
    const reordered = await f.dispatch("eb.history.append", f.host, { ...secondRequest, requestId: uuidv7(), event: { text: "继续", role: "assistant" } });
    assert.deepEqual(reordered, second);
    await assert.rejects(f.dispatch("eb.history.append", f.host, { ...secondRequest, requestId: uuidv7(), event: { role: "assistant", text: "篡改" } }), { code: "idempotency_conflict" });
  });
});

test("缺段屏障阻断上下文安装，补齐后以 expectedRevision CAS", async () => {
  await withEbAuthority(async (f) => {
    await createEbAssignment(f);
    await f.dispatch("eb.history.append", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "授权正文", branchId: "main", sequence: 2, previousHash: `sha256:${"a".repeat(64)}`, event: { role: "toolResult", text: "尾段" } });
    assert.deepEqual(await f.dispatch("eb.history.barrier", f.host, { engagementId: f.engagementId, sessionId: "授权正文", branchId: "main", throughSequence: 2 }), { sessionId: "授权正文", branchId: "main", complete: false, watermark: 0, headHash: null });
    await assert.rejects(f.dispatch("eb.context.install", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "授权正文", expectedRevision: 0, sourceWatermark: 2, messages: [] }), { code: "conflict" });
  });
});

test("上下文查询保留真实 messages/digest，并拒绝旧 revision 覆盖", async () => {
  await withEbAuthority(async (f) => {
    await createEbAssignment(f);
    const first = await f.dispatch("eb.history.append", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "授权正文", branchId: "main", sequence: 1, previousHash: null, event: { role: "user", text: "开始" } });
    const installed = await f.dispatch("eb.context.install", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "授权正文", expectedRevision: 0, sourceWatermark: first.watermark, messages: [{ role: "user", text: "开始" }] });
    assert.equal(installed.revision, 1);
    assert.equal(installed.digest, digest(installed.messages));
    assert.deepEqual(await f.dispatch("eb.context.query", f.host, { engagementId: f.engagementId, sessionId: "授权正文" }), installed);
    await assert.rejects(f.dispatch("eb.context.install", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "授权正文", expectedRevision: 0, sourceWatermark: 1, messages: [] }), { code: "conflict" });
  });
});

test("历史和上下文严格绑定项目与持久会话", async () => {
  await withEbAuthority(async (f) => {
    await createEbAssignment(f);
    await assert.rejects(f.dispatch("eb.history.append", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "不存在会话", branchId: "main", sequence: 1, previousHash: null, event: { role: "user", text: "越权" } }), { code: "authorization_error" });
    await assert.rejects(f.dispatch("eb.history.append", f.host, { engagementId: uuidv7(), requestId: uuidv7(), sessionId: "授权正文", branchId: "main", sequence: 1, previousHash: null, event: { role: "user", text: "跨项目" } }), { code: "authorization_error" });
    await assert.rejects(f.dispatch("eb.history.append", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: "授权正文", branchId: "side", sequence: 1, previousHash: null, event: { role: "user", text: "旁支" } }), { code: "validation_error" });
  });
});
