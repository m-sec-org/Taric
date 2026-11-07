import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { digest, openSpool, type DeliveryEnvelope } from "../../../src/runtime/spool.js";

const TEST_SPOOL_POLICY = {
  maxBytes: 8 * 1024 * 1024,
  maxEnvelopeBytes: 1024 * 1024,
  terminalReserveBytes: 512 * 1024,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
};

function envelope(body: Record<string, unknown>, id = "交付一"): DeliveryEnvelope {
  return {
    id,
    runId: "执行一",
    body,
    payloadHash: digest(body),
    supervisorIncarnation: "监管一",
    createdAt: "2026-11-07T00:00:00Z",
  };
}

test("确认收件后冷重开仍能还原相同报告字节", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy: TEST_SPOOL_POLICY };
  const original = envelope({ report: "测试报告原文", requestId: "交付一" });
  let spool = await openSpool(options);
  try {
    await spool.put(original);
    await spool.close();
    spool = await openSpool(options);
    expect(await spool.pending()).toEqual([original]);
    await expect(spool.put({ ...original, body: { report: "替换内容" }, payloadHash: digest({ report: "替换内容" }) })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(spool.put({ ...original, body: { report: "再次替换" } })).rejects.toMatchObject({ code: "idempotency_conflict" });
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("同一正文重复收件保持 pending_commit 且 ACK 持久后才删除", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-ack-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy: TEST_SPOOL_POLICY };
  const item = envelope({ report: "持久正文" }, "交付二");
  const receipt = { receiptId: "authority-1", status: "accepted" };
  let spool = await openSpool(options);
  try {
    expect(await spool.put(item)).toEqual({ id: item.id, payloadHash: item.payloadHash, state: "pending_commit" });
    expect(await spool.put(item)).toEqual({ id: item.id, payloadHash: item.payloadHash, state: "pending_commit" });
    await spool.ack(item.id, receipt);
    await spool.close();
    spool = await openSpool(options);
    expect(await spool.pending()).toEqual([]);
    await expect(spool.ack(item.id, receipt)).resolves.toBeUndefined();
    await expect(spool.put(item)).rejects.toMatchObject({ code: "already_acked" });
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("未知字段、错误摘要和超大正文显式拒绝", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-schema-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy: { ...TEST_SPOOL_POLICY, maxEnvelopeBytes: 256 } };
  const spool = await openSpool(options);
  try {
    await expect(spool.put({ ...envelope({ ok: true }), extra: true } as never)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(spool.put({ ...envelope({ ok: true }), payloadHash: "sha256:" + "0".repeat(64) })).rejects.toMatchObject({ code: "payload_hash_mismatch" });
    await expect(spool.put(envelope({ text: "x".repeat(1000) }))).rejects.toMatchObject({ code: "quota_exceeded" });
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
  }
});
