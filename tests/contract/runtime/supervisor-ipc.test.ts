import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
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
  const server = await createSupervisorIpcServer({ socketPath, supervisor: new Supervisor(), capabilities: new Map([["运行", "能力"]]), verifyPeer: () => false });
  try {
    const response = await send(socketPath, { version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "能力" });
    expect(response.ok).toBe(false);
    expect(response.error).toContain("peer");
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("真实 UDS 拒绝错误 run 能力", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-ipc-capability-"));
  const socketPath = join(root, "supervisor.sock");
  const server = await createSupervisorIpcServer({ socketPath, supervisor: new Supervisor(), capabilities: new Map([["运行", "能力"]]), verifyPeer: () => true });
  try {
    const response = await send(socketPath, { version: 1, requestId: "请求", command: "observe", runId: "运行", capability: "旧能力" });
    expect(response.ok).toBe(false);
    expect(response.error).toContain("能力");
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
