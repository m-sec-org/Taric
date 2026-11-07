import { chmod, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import type { SupervisorClient } from "../types/runtime.js";

export type SupervisorIpcCommand = "closeGate" | "observe" | "stop";
export type SupervisorIpcRequest = {
  version: 1;
  requestId: string;
  command: SupervisorIpcCommand;
  runId: string;
  payloadHash?: string;
  capability: string;
};

export type SupervisorIpcOptions = {
  socketPath: string;
  supervisor: SupervisorClient;
  capabilities: ReadonlyMap<string, string>;
  verifyPeer: (socket: Socket) => boolean | Promise<boolean>;
  maxMessageBytes?: number;
  deadlineMs?: number;
};

export function parseSupervisorIpcRequest(value: unknown, maxMessageBytes = 64 * 1024): SupervisorIpcRequest {
  const encoded = JSON.stringify(value);
  if (typeof encoded !== "string") throw new Error("IPC 请求必须是 JSON 值");
  if (Buffer.byteLength(encoded, "utf8") > maxMessageBytes) throw new Error("IPC 消息超过大小上限");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("IPC 请求必须是对象");
  const candidate = value as Record<string, unknown>;
  const keys = Object.keys(candidate);
  const allowed = new Set(["capability", "command", "payloadHash", "requestId", "runId", "version"]);
  if (keys.some((key) => !allowed.has(key))) throw new Error("IPC 请求含未知字段");
  if (candidate.version !== 1 || typeof candidate.requestId !== "string" || !candidate.requestId || typeof candidate.runId !== "string" || !candidate.runId || typeof candidate.capability !== "string" || !candidate.capability) throw new Error("IPC 请求头无效");
  if (!["closeGate", "observe", "stop"].includes(String(candidate.command))) throw new Error("IPC 命令无效");
  if (candidate.command === "closeGate" && (typeof candidate.payloadHash !== "string" || !candidate.payloadHash)) throw new Error("关门请求缺少 payloadHash");
  if (candidate.command !== "closeGate" && "payloadHash" in candidate) throw new Error("非关门请求不能携带 payloadHash");
  return candidate as unknown as SupervisorIpcRequest;
}

export function authorizeSupervisorIpcRequest(request: SupervisorIpcRequest, capabilities: ReadonlyMap<string, string>): void {
  if (capabilities.get(request.runId) !== request.capability) throw new Error("IPC 能力不匹配");
}

function writeResponse(socket: Socket, value: unknown): void { socket.write(`${JSON.stringify(value)}\n`); }

export async function createSupervisorIpcServer(options: SupervisorIpcOptions): Promise<{ close(): Promise<void>; socketPath: string }> {
  if (!options.verifyPeer) throw new Error("IPC 必须提供可信 peer 验证器");
  const max = options.maxMessageBytes ?? 64 * 1024;
  const deadline = options.deadlineMs ?? 5_000;
  await mkdir(dirname(options.socketPath), { recursive: true, mode: 0o700 });
  await chmod(dirname(options.socketPath), 0o700);
  await unlink(options.socketPath).catch((error: unknown) => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  const server = createServer((socket) => {
    socket.setTimeout(deadline, () => socket.destroy(new Error("IPC 请求超时")));
    let buffer = "";
    let requestId = randomUUID();
    socket.on("data", async (chunk) => {
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer) > max) { socket.destroy(new Error("IPC 消息超过大小上限")); return; }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = "";
      try {
        if (!await options.verifyPeer(socket)) throw new Error("IPC peer 不可信");
        const request = parseSupervisorIpcRequest(JSON.parse(line), max);
        requestId = request.requestId;
        authorizeSupervisorIpcRequest(request, options.capabilities);
        const result = request.command === "closeGate"
          ? options.supervisor.closeGate(request.runId, request.payloadHash!)
          : request.command === "observe" ? await options.supervisor.observe(request.runId) : await options.supervisor.stop(request.runId);
        writeResponse(socket, { version: 1, requestId: request.requestId, ok: true, result: result ?? null });
      } catch (error) {
        writeResponse(socket, { version: 1, requestId, ok: false, error: error instanceof Error ? error.message : "IPC 请求失败" });
        socket.end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(options.socketPath, () => resolve()); });
  await chmod(options.socketPath, 0o600);
  return { socketPath: options.socketPath, close: async () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}
