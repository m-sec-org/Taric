import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { digest, openSpool, type DeliveryEnvelope } from "../../../src/runtime/spool.js";

const TEST_SPOOL_POLICY = {
  maxBytes: 8 * 1024 * 1024,
  maxEnvelopeBytes: 1024 * 1024,
  terminalReserveBytes: 512 * 1024,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
};

const UUIDS = {
  engagement: "018f2a9e-5c3b-7abc-8def-0123456789ab",
  assignment: "018f2a9e-5c3b-7abc-8def-0123456789ac",
  workItem: "018f2a9e-5c3b-7abc-8def-0123456789ad",
  run: "018f2a9e-5c3b-7abc-8def-0123456789ae",
  attempt: "018f2a9e-5c3b-7abc-8def-0123456789af",
  report: "018f2a9e-5c3b-7abc-8def-0123456789a0",
};

function reportBody(reportBytesBase64 = "5rWL6K+V5paH5qGj5LiN5a2X") {
  return {
    engagementId: UUIDS.engagement,
    requestId: "报告请求一",
    expectedRevision: 1,
    assignmentId: UUIDS.assignment,
    fence: { workItemId: UUIDS.workItem, runId: UUIDS.run, attemptId: UUIDS.attempt, generation: 1, owner: "主机一", managerEpoch: 1 },
    reportId: UUIDS.report,
    submissionKind: "final" as const,
    reportBytesBase64,
    checklistResults: [{ itemId: "检查一", conclusion: "通过", evidenceRefs: ["证据一"] }],
    evidenceRefs: [{ ref: "证据一", hash: null }],
    historyWatermark: { sessionId: "历史一", branchId: "main" as const, throughSequence: 0 },
  };
}

function envelope(body = reportBody(), id = "交付一"): DeliveryEnvelope {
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
  const original = envelope();
  let spool = await openSpool(options);
  try {
    await spool.put(original);
    await spool.close();
    spool = await openSpool(options);
    expect(await spool.pending()).toEqual([original]);
    const replacement = reportBody("5Y+R5oGv5LqM");
    await expect(spool.put({ ...original, body: replacement, payloadHash: digest(replacement) })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(spool.put({ ...original, body: { ...original.body, reportBytesBase64: "5Y+R5oGv5LqM" } as never })).rejects.toMatchObject({ code: "idempotency_conflict" });
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("同一正文重复收件保持 pending_commit 且 ACK 持久后才删除", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-ack-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy: TEST_SPOOL_POLICY };
  const item = envelope(reportBody("5rWL6K+V5YaF5a6J"), "交付二");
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
    await expect(spool.ack(item.id, { receiptId: "other-receipt" })).rejects.toMatchObject({ code: "idempotency_conflict" });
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
    await expect(spool.put({ ...envelope(), body: { ...envelope().body, bad: true } as never, extra: true } as never)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(spool.put({ ...envelope(), payloadHash: "sha256:" + "0".repeat(64) })).rejects.toMatchObject({ code: "payload_hash_mismatch" });
    await expect(spool.put(envelope({ ...reportBody(), reportBytesBase64: Buffer.from("x".repeat(700)).toString("base64") }))).rejects.toMatchObject({ code: "quota_exceeded" });
    await expect(spool.put({ ...envelope(), createdAt: "2026-02-31T00:00:00Z" })).rejects.toMatchObject({ code: "invalid_input" });
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("同一 ID 并发不同正文只有一个写入者成功", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-concurrent-"));
  const options = { root: dir, keyPath: join(dir, "key"), policy: TEST_SPOOL_POLICY };
  const first = envelope(reportBody("5rWL6K+V5YaF5a6J"), "并发交付");
  const secondBody = reportBody("5Y+R5oGv5LqM");
  const spool = await openSpool(options);
  try {
    const outcomes = await Promise.allSettled([spool.put(first), spool.put({ ...first, body: secondBody, payloadHash: digest(secondBody) })]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === "rejected").map((result) => (result as PromiseRejectedResult).reason.code)).toEqual(["idempotency_conflict"]);
  } finally {
    await spool.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker IPC 能处理拆分初始化帧和合并响应帧", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ez-spool-ipc-"));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../src/runtime/spool-worker.ts", import.meta.url)), "--worker"], { stdio: ["pipe", "pipe", "ignore"] });
  let buffer = "";
  const frames = (count: number) => new Promise<Record<string, unknown>[]>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("worker frame timeout")), 3000);
    const responses: Record<string, unknown>[] = [];
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf("\n");
      while (newline >= 0) { const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); responses.push(JSON.parse(line) as Record<string, unknown>); newline = buffer.indexOf("\n"); }
      if (responses.length >= count) { clearTimeout(timer); child.stdout.off("data", onData); resolve(responses); }
    };
    child.stdout.on("data", onData);
  });
  try {
    const init = JSON.stringify({ requestId: 1, command: "init", options: { root: dir, keyPath: join(dir, "key"), policy: TEST_SPOOL_POLICY } }) + "\n";
    const initResponse = frames(1);
    child.stdin.write(init.slice(0, 7)); child.stdin.write(init.slice(7));
    expect((await initResponse)[0]).toMatchObject({ requestId: 1, ok: true });
    const responses = frames(2);
    child.stdin.write(JSON.stringify({ requestId: 2, command: "pending" }) + "\n" + JSON.stringify({ requestId: 3, command: "close" }) + "\n");
    expect((await responses)[0]).toMatchObject({ requestId: 2, ok: true, result: [] });
    expect((await responses)[1]).toMatchObject({ requestId: 3, ok: true });
  } finally {
    child.kill("SIGTERM");
    await rm(dir, { recursive: true, force: true });
  }
});
