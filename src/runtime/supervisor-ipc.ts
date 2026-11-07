import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { createConnection, createServer, type Socket } from "node:net";
import type { SupervisorClient } from "../types/runtime.js";
import { isOwnerLock, type OwnerLock } from "./incarnation.js";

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
  ownerLock: OwnerLock;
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

function monotonicMilliseconds(): number { return Number(process.hrtime.bigint()) / 1_000_000; }

async function removeStaleSocket(socketPath: string): Promise<void> {
  try { await lstat(socketPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const active = await new Promise<boolean>((resolve) => {
    const probe = createConnection(socketPath);
    const finish = (value: boolean) => { probe.destroy(); resolve(value); };
    probe.once("connect", () => finish(true));
    probe.once("error", () => finish(false));
    probe.setTimeout(100, () => finish(false));
  });
  if (active) throw new Error("IPC socket 已有活跃 Supervisor");
  await unlink(socketPath);
}

export async function createSupervisorIpcServer(options: SupervisorIpcOptions): Promise<{ close(): Promise<void>; socketPath: string }> {
  if (!options.verifyPeer) throw new Error("IPC 必须提供可信 peer 验证器");
  if (!isOwnerLock(options.ownerLock)) throw new Error("IPC 必须提供排他 owner token");
  const max = options.maxMessageBytes ?? 64 * 1024;
  const deadline = options.deadlineMs ?? 5_000;
  await mkdir(dirname(options.socketPath), { recursive: true, mode: 0o700 });
  await chmod(dirname(options.socketPath), 0o700);
  await removeStaleSocket(options.socketPath);
  const server = createServer((socket) => {
    let buffer = "";
    let requestId: string | null = null;
    let deadlineAt = Number.POSITIVE_INFINITY;
    let handled = false;
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expire = () => { expired = true; socket.destroy(); };
    const remaining = () => Math.max(0, deadlineAt - monotonicMilliseconds());
    const withinDeadline = async <T>(operation: Promise<T>): Promise<T> => {
      const left = remaining();
      if (left <= 0) throw new Error("IPC 请求超时");
      return new Promise<T>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("IPC 请求超时")), left);
        operation.then((value) => { clearTimeout(timeout); resolve(value); }, (error) => { clearTimeout(timeout); reject(error); });
      });
    };
    socket.on("data", async (chunk) => {
      if (handled || expired) { socket.destroy(new Error("IPC 单请求连接不得携带额外帧")); return; }
      if (!buffer) {
        deadlineAt = monotonicMilliseconds() + deadline;
        timer = setTimeout(expire, deadline);
      }
      buffer += chunk.toString("utf8");
      if (remaining() <= 0 || Buffer.byteLength(buffer) > max) { expire(); return; }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      const remainder = buffer.slice(newline + 1);
      buffer = "";
      handled = true;
      try {
        const parsed = JSON.parse(line) as unknown;
        const request = parseSupervisorIpcRequest(parsed, max);
        requestId = request.requestId;
        if (remainder.length > 0) throw new Error("IPC 单请求连接不得携带额外帧");
        if (!await withinDeadline(Promise.resolve(options.verifyPeer(socket)))) throw new Error("IPC peer 不可信");
        authorizeSupervisorIpcRequest(request, options.capabilities);
        const resultPromise = request.command === "closeGate"
          ? options.supervisor.closeGate(request.runId, request.payloadHash!)
          : request.command === "observe" ? options.supervisor.observe(request.runId) : options.supervisor.stop(request.runId);
        const result = await withinDeadline(Promise.resolve(resultPromise));
        if (expired || remaining() <= 0) return;
        writeResponse(socket, { version: 1, requestId: request.requestId, ok: true, result: result ?? null });
        socket.end();
      } catch (error) {
        if (expired || remaining() <= 0) { expire(); return; }
        writeResponse(socket, { version: 1, requestId, ok: false, error: error instanceof Error ? error.message : "IPC 请求失败" });
        socket.end();
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(options.socketPath, () => resolve()); });
  await chmod(options.socketPath, 0o600);
  return { socketPath: options.socketPath, close: async () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}
