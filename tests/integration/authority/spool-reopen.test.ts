import { expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { digest, openSpool, type DeliveryEnvelope } from "../../../src/runtime/spool.js";

const policy = { maxBytes: 2 * 1024 * 1024, maxEnvelopeBytes: 256 * 1024, terminalReserveBytes: 64 * 1024, retentionMs: 10 };
const makeEnvelope = (): DeliveryEnvelope => {
  const body = { report: "重开验证", requestId: "重开一" };
  return { id: "重开交付", runId: "重开执行", body, payloadHash: digest(body), supervisorIncarnation: "监管重开", createdAt: "2026-11-07T00:00:00Z" };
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
    const body = { report: "x".repeat(700) };
    await expect(spool.put({ ...makeEnvelope(), id: "配额交付", body, payloadHash: digest(body) })).rejects.toMatchObject({ code: "quota_exceeded" });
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
  try {
    const item = makeEnvelope();
    await spool.put(item);
    await spool.close();
    const record = join(dir, "records", (await readdir(join(dir, "records"))).find((name) => name.endsWith(".spool"))!);
    const backup = join(dir, "record-backup");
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
  }
});
