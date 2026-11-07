import { expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { digest, openSpool, type DeliveryEnvelope } from "../../../src/runtime/spool.js";

const policy = { maxBytes: 2 * 1024 * 1024, maxEnvelopeBytes: 256 * 1024, terminalReserveBytes: 64 * 1024, retentionMs: 10 };
const body = (reportBytesBase64 = "6YeN5LqM5rWL6K+V") => ({
  engagementId: "018f2a9e-5c3b-7abc-8def-0123456789ab",
  requestId: "重开报告请求",
  expectedRevision: 1,
  assignmentId: "018f2a9e-5c3b-7abc-8def-0123456789ac",
  fence: { workItemId: "018f2a9e-5c3b-7abc-8def-0123456789ad", runId: "018f2a9e-5c3b-7abc-8def-0123456789ae", attemptId: "018f2a9e-5c3b-7abc-8def-0123456789af", generation: 1, owner: "重开主机", managerEpoch: 1 },
  reportId: "018f2a9e-5c3b-7abc-8def-0123456789a0",
  submissionKind: "final" as const,
  reportBytesBase64,
  checklistResults: [],
  evidenceRefs: [],
  historyWatermark: { sessionId: "重开历史", branchId: "main" as const, throughSequence: 0 },
});
const makeEnvelope = (): DeliveryEnvelope => {
  const content = body();
  return { id: "重开交付", runId: "重开执行", body: content, payloadHash: digest(content), supervisorIncarnation: "监管重开", createdAt: "2026-11-07T00:00:00Z" };
};

test("正文篡改、坏 tag 和缺少密钥不会伪装成已接收", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-integrity-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy };
  let spool = await openSpool(options);
  try {
    await spool.put(makeEnvelope());
    await spool.close();
    const record = join(dir, "records", (await readdir(join(dir, "records"))).find((name) => name.endsWith(".spool"))!);
    const bytes = await Bun.file(record).arrayBuffer();
    const altered = new Uint8Array(bytes); altered[altered.length - 1] ^= 1;
    await writeFile(record, altered);
    await expect(openSpool(options)).rejects.toMatchObject({ code: "integrity_error" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("配额拒绝时保留终态预留并返回明确错误", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-quota-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy: { maxBytes: 1024, maxEnvelopeBytes: 900, terminalReserveBytes: 512, retentionMs: 1000 } };
  const spool = await openSpool(options);
  try {
    const content = body(Buffer.from("x".repeat(1800)).toString("base64"));
    await expect(spool.put({ ...makeEnvelope(), id: "配额交付", body: content, payloadHash: digest(content) })).rejects.toMatchObject({ code: "quota_exceeded" });
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("冷重开缺少密钥或发现半写记录时显式拒绝", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-reopen-boundary-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy };
  const spool = await openSpool(options);
  try {
    await spool.put(makeEnvelope());
    await spool.close();
    await unlink(options.keyPath);
    await expect(openSpool(options)).rejects.toMatchObject({ code: "key_missing" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const partialRoot = await mkdtemp(join(tmpdir(), "ez-spool-partial-"));
  try {
    const partialOptions = { root: partialRoot, keyPath: join(partialRoot, "key"), policy };
    const partialSpool = await openSpool(partialOptions);
    await partialSpool.close();
    await writeFile(join(partialRoot, "records", "incomplete.tmp"), "half");
    await expect(openSpool(partialOptions)).rejects.toMatchObject({ code: "partial_write" });
  } finally {
    await rm(partialRoot, { recursive: true, force: true });
  }
});

test("ACK 已落盘但正文删除中断时冷重开继续完成删除", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-ack-recovery-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy };
  let spool = await openSpool(options);
  let backup: string | undefined;
  try {
    const item = makeEnvelope();
    await spool.put(item);
    await spool.close();
    const record = join(dir, "records", (await readdir(join(dir, "records"))).find((name) => name.endsWith(".spool"))!);
    backup = join(tmpdir(), `ez-spool-record-backup-${Date.now()}`);
    await copyFile(record, backup);
    spool = await openSpool(options);
    await spool.ack(item.id, { receiptId: "ack-recovery" });
    await spool.close();
    await copyFile(backup, record);
    spool = await openSpool(options);
    expect(await spool.pending()).toEqual([]);
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
    if (backup) await unlink(backup).catch(() => undefined);
  }
});

test("已有 ACK 且残留正文损坏时重试必须返回完整性错误", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-ack-corrupt-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy };
  let spool = await openSpool(options);
  try {
    const item = makeEnvelope();
    await spool.put(item);
    await spool.close();
    const record = join(dir, "records", (await readdir(join(dir, "records"))).find((name) => name.endsWith(".spool"))!);
    const backup = join(tmpdir(), `ez-spool-corrupt-backup-${Date.now()}`);
    await copyFile(record, backup);
    spool = await openSpool(options);
    await spool.ack(item.id, { receiptId: "ack-corrupt" });
    const corrupted = await Bun.file(backup).arrayBuffer();
    const bytes = new Uint8Array(corrupted); bytes[bytes.length - 1] ^= 1;
    await writeFile(record, bytes);
    await expect(spool.ack(item.id, { receiptId: "ack-corrupt" })).rejects.toMatchObject({ code: "integrity_error" });
    await unlink(backup);
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("已有 ACK 的截断、坏头 JSON 和坏头字段残留统一返回完整性错误", async () => {
  const corruptions: Array<[string, (bytes: Uint8Array) => Uint8Array]> = [
    ["截断密文", (bytes) => bytes.slice(0, -3)],
    ["无效头 JSON", (bytes) => { const newline = bytes.indexOf(10); const bad = new TextEncoder().encode("{坏头"); const result = new Uint8Array(bad.length + 1 + bytes.length - newline - 1); result.set(bad); result[bad.length] = 10; result.set(bytes.slice(newline + 1), bad.length + 1); return result; }],
    ["坏头字段", (bytes) => { const newline = bytes.indexOf(10); const bad = new TextEncoder().encode('{"version":2}'); const result = new Uint8Array(bad.length + 1 + bytes.length - newline - 1); result.set(bad); result[bad.length] = 10; result.set(bytes.slice(newline + 1), bad.length + 1); return result; }],
  ];
  for (const [label, mutate] of corruptions) {
    const dir = await mkdtemp(join(tmpdir(), `ez-spool-ack-${label}-`));
    const options = { root: dir, keyPath: join(dir, "key"), policy };
    let spool = await openSpool(options);
    try {
      const item = makeEnvelope();
      await spool.put(item);
      await spool.close();
      const record = join(dir, "records", (await readdir(join(dir, "records"))).find((name) => name.endsWith(".spool"))!);
      const backup = new Uint8Array(await Bun.file(record).arrayBuffer());
      spool = await openSpool(options);
      await spool.ack(item.id, { receiptId: `ack-${label}` });
      await writeFile(record, mutate(backup));
      await expect(spool.ack(item.id, { receiptId: `ack-${label}` })).rejects.toMatchObject({ code: "integrity_error" });
    } finally {
      await spool.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("已有 ACK 字节占用后新的正文仍受总 quota 限制", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-ack-quota-"));
  const quotaPolicy = { maxBytes: 1800, maxEnvelopeBytes: 900, terminalReserveBytes: 0, retentionMs: 1000 };
  const options = { root: dir, keyPath: join(dir, "key"), policy: quotaPolicy };
  let spool = await openSpool(options);
  try {
    const first = makeEnvelope();
    await spool.put(first);
    await spool.ack(first.id, { receiptId: "r".repeat(100) });
    const secondBody = body(Buffer.from("y".repeat(300)).toString("base64"));
    await expect(spool.put({ ...makeEnvelope(), id: "第二交付", body: secondBody, payloadHash: digest(secondBody) })).rejects.toMatchObject({ code: "quota_exceeded" });
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
  }
});
