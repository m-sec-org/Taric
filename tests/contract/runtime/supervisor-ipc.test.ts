import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createConnection, createServer } from "node:net";
import { acquireOwnerLock, openFixedLock } from "../../../src/runtime/incarnation.js";
import { authorizeSupervisorIpcRequest, createSupervisorIpcServer, parseSupervisorIpcRequest } from "../../../src/runtime/supervisor-ipc.js";
import { Supervisor } from "../../../src/runtime/supervisor.js";

test("IPC 拒绝旧协议版本和未知字段", () => {
  expect(() => parseSupervisorIpcRequest({ version: 0, requestId: "请求", command: "observe", runId: "运行", capability: "能力" })).toThrow("请求头");
  expect(() => parseSupervisorIpcRequest({ version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "能力", role: "host" })).toThrow("未知字段");
});

test("IPC 拒绝错误能力和超限消息", () => {
  const request = parseSupervisorIpcRequest({ version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "旧能力" });
  expect(() => authorizeSupervisorIpcRequest(request, new Map([["运行", "新能力"]]))).toThrow("能力不匹配");
  expect(() => parseSupervisorIpcRequest({ version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "能力" }, 10)).toThrow("大小上限");
});

test("IPC 消息上限按 UTF-8 字节计算", () => {
  expect(() => parseSupervisorIpcRequest({ version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "能力" }, 80)).toThrow("大小上限");
});

test("IPC 拒绝没有排他 owner token 的普通文件句柄", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-owner-token-"));
  const socketPath = join(root, "supervisor.sock");
  const arbitraryHandle = await openFixedLock(join(root, "arbitrary.lock"));
  try {
    await expect(createSupervisorIpcServer({ socketPath, ownerLock: arbitraryHandle, supervisor: new Supervisor(), capabilities: new Map(), verifyPeer: () => true })).rejects.toThrow("owner token");
  } finally {
    await arbitraryHandle.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("JSON 无法解析时错误响应明确使用空 requestId", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-parse-error-"));
  const socketPath = join(root, "supervisor.sock");
  const ownerLock = await acquireOwnerLock(join(root, "owner.lock"));
  const server = await createSupervisorIpcServer({ socketPath, ownerLock, supervisor: new Supervisor(), capabilities: new Map(), verifyPeer: () => true });
  try {
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = createConnection(socketPath);
      let buffer = "";
      socket.once("error", reject);
      socket.on("data", (chunk) => { buffer += chunk.toString(); const line = buffer.split("\n")[0]; if (line) resolve(JSON.parse(line) as Record<string, unknown>); });
      socket.on("connect", () => socket.write("不是 JSON\n"));
    });
    expect(response.ok).toBe(false);
    expect(response.requestId).toBeNull();
  } finally {
    await server.close();
    await ownerLock.release();
    await rm(root, { recursive: true, force: true });
  }
});

async function send(socketPath: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    socket.once("error", reject);
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const line = buffer.split("\n")[0];
      if (!line) return;
      socket.end();
      resolve(JSON.parse(line) as Record<string, unknown>);
    });
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
  });
}

test("真实 UDS 拒绝不可信 peer", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-peer-"));
  const socketPath = join(root, "supervisor.sock");
  const ownerLock = await acquireOwnerLock(join(root, "owner.lock"));
  const server = await createSupervisorIpcServer({ socketPath, ownerLock, supervisor: new Supervisor(), capabilities: new Map([["运行", "能力"]]), verifyPeer: () => false });
  try {
    const response = await send(socketPath, { version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "能力" });
    expect(response.ok).toBe(false);
    expect(response.error).toContain("peer");
  } finally {
    await server.close();
    await ownerLock.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("真实 UDS 拒绝错误 run 能力", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-capability-"));
  const socketPath = join(root, "supervisor.sock");
  const ownerLock = await acquireOwnerLock(join(root, "owner.lock"));
  const server = await createSupervisorIpcServer({ socketPath, ownerLock, supervisor: new Supervisor(), capabilities: new Map([["运行", "能力"]]), verifyPeer: () => true });
  try {
    const response = await send(socketPath, { version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "旧能力" });
    expect(response.ok).toBe(false);
    expect(response.error).toContain("能力");
  } finally {
    await server.close();
    await ownerLock.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("活跃 UDS 不得被第二个服务覆盖", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-active-"));
  const socketPath = join(root, "supervisor.sock");
  const ownerLock = await acquireOwnerLock(join(root, "owner.lock"));
  const first = await createSupervisorIpcServer({ socketPath, ownerLock, supervisor: new Supervisor(), capabilities: new Map([["运行", "能力"]]), verifyPeer: () => true });
  const secondLock = await acquireOwnerLock(join(root, "owner-2.lock"));
  try {
    await expect(createSupervisorIpcServer({ socketPath, ownerLock: secondLock, supervisor: new Supervisor(), capabilities: new Map(), verifyPeer: () => true })).rejects.toThrow("活跃");
  } finally {
    await first.close();
    await ownerLock.release();
    await secondLock.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("无监听者的旧 UDS 路径可清理后重新绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-stale-"));
  const socketPath = join(root, "supervisor.sock");
  const ownerLock = await acquireOwnerLock(join(root, "owner.lock"));
  const stale = createServer();
  await new Promise<void>((resolve) => stale.listen(socketPath, () => resolve()));
  await new Promise<void>((resolve, reject) => stale.close((error) => error ? reject(error) : resolve()));
  try {
    const server = await createSupervisorIpcServer({ socketPath, ownerLock, supervisor: new Supervisor(), capabilities: new Map(), verifyPeer: () => true });
    await server.close();
  } finally {
    await ownerLock.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("慢速分片输入超过绝对 deadline 后关闭且不执行处理器", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-deadline-"));
  const socketPath = join(root, "supervisor.sock");
  const ownerLock = await acquireOwnerLock(join(root, "owner.lock"));
  let called = false;
  const server = await createSupervisorIpcServer({ socketPath, ownerLock, deadlineMs: 50, supervisor: { closeGate: () => { called = true; throw new Error("不应执行"); }, observe: async () => { called = true; throw new Error("不应执行"); }, stop: async () => { called = true; } }, capabilities: new Map([["运行", "能力"]]), verifyPeer: () => true });
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection(socketPath);
      socket.once("error", () => resolve());
      socket.once("close", () => resolve());
      socket.once("connect", () => {
        socket.write('{"version":1,"requestId":"请求","command":"observe","runId":"运行","capability":"能力"');
        setTimeout(() => socket.write("}\n"), 80);
      });
      setTimeout(() => reject(new Error("慢速输入未在 deadline 内关闭")), 500);
    });
    expect(called).toBe(false);
  } finally {
    await server.close();
    await ownerLock.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("handler 超过绝对 deadline 后不写回响应", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-handler-deadline-"));
  const socketPath = join(root, "supervisor.sock");
  const ownerLock = await acquireOwnerLock(join(root, "owner.lock"));
  let responseBytes = "";
  let handlerCalled = false;
  const server = await createSupervisorIpcServer({ socketPath, ownerLock, deadlineMs: 30, supervisor: { closeGate: () => { throw new Error("不应执行"); }, observe: async () => { handlerCalled = true; await new Promise((resolve) => setTimeout(resolve, 100)); return { identity: { state: "unbound" }, outcome: "unknown", treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: null }; }, stop: async () => {} }, capabilities: new Map([["运行", "能力"]]), verifyPeer: () => true });
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection(socketPath);
      socket.on("data", (chunk) => { responseBytes += chunk.toString(); });
      socket.once("error", () => resolve());
      socket.once("close", () => resolve());
      socket.once("connect", () => socket.write(`${JSON.stringify({ version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "能力" })}\n`));
      setTimeout(() => reject(new Error("handler deadline 未关闭连接")), 500);
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(handlerCalled).toBe(true);
    expect(responseBytes).toBe("");
  } finally {
    await server.close();
    await ownerLock.release();
    await rm(root, { recursive: true, force: true });
  }
});

test("单请求协议拒绝同一连接中的额外帧", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-frame-"));
  const socketPath = join(root, "supervisor.sock");
  const ownerLock = await acquireOwnerLock(join(root, "owner.lock"));
  const server = await createSupervisorIpcServer({ socketPath, ownerLock, supervisor: new Supervisor(), capabilities: new Map([["运行", "能力"]]), verifyPeer: () => true });
  try {
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = createConnection(socketPath);
      let buffer = "";
      socket.once("error", reject);
      socket.on("data", (chunk) => { buffer += chunk.toString(); const line = buffer.split("\n")[0]; if (line) resolve(JSON.parse(line) as Record<string, unknown>); });
      socket.on("connect", () => {
        const frame = JSON.stringify({ version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "能力" });
        socket.write(`${frame}\n${frame}\n`);
      });
    });
    expect(response.ok).toBe(false);
    expect(response.error).toContain("单请求");
  } finally {
    await server.close();
    await ownerLock.release();
    await rm(root, { recursive: true, force: true });
  }
});
