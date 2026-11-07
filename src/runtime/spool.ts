import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SpoolError, type DeliveryEnvelope, type SpoolReceipt } from "../types/delivery.js";
import type { JsonObject } from "../types/json.js";
import { DEFAULT_SPOOL_POLICY, assertSpoolPolicy, type SpoolPolicy } from "../config/spool-policy.js";

export { canonicalJson, digest, assertDeliveryEnvelope, SpoolError } from "../types/delivery.js";
export type { DeliveryEnvelope, SpoolReceipt } from "../types/delivery.js";
export type { SpoolPolicy } from "../config/spool-policy.js";

export type Spool = {
  put(envelope: DeliveryEnvelope): Promise<SpoolReceipt>;
  pending(): Promise<DeliveryEnvelope[]>;
  ack(id: string, authorityReceipt: JsonObject): Promise<void>;
  close(): Promise<void>;
};
export type OpenSpoolOptions = { root: string; keyPath: string; policy?: SpoolPolicy };

type WorkerResponse = { requestId: number; ok: true; result: unknown } | { requestId: number; ok: false; error: { code: string; message: string; details?: JsonObject } };
const MAX_IPC_FRAME_BYTES = 1024 * 1024;
const MAX_INFLIGHT = 32;

class WorkerSpool implements Spool {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
  #nextId = 1;
  #buffer = "";
  #closed = false;
  readonly #unknown = new Set<string>();
  constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#receive(chunk));
    child.stderr.on("data", (chunk: Buffer | string) => process.stderr.write(chunk));
    child.on("error", (error) => this.#rejectAll(new SpoolError("worker_unavailable", `spool worker 不可用: ${error.message}`)));
    child.on("exit", (code, signal) => { if (!this.#closed) this.#rejectAll(new SpoolError("worker_exit", `spool worker 异常退出: ${code ?? signal}`)); });
  }
  #rejectAll(error: Error): void { for (const pending of this.#pending.values()) pending.reject(error); this.#pending.clear(); }
  #receive(chunk: string): void {
    this.#buffer += chunk; let newline = this.#buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline); this.#buffer = this.#buffer.slice(newline + 1); newline = this.#buffer.indexOf("\n");
      if (Buffer.byteLength(line, "utf8") > MAX_IPC_FRAME_BYTES) { this.#rejectAll(new SpoolError("worker_protocol", "spool worker 响应超过单帧字节上限")); this.#child.kill("SIGTERM"); return; }
      let response: WorkerResponse;
      try { response = JSON.parse(line) as WorkerResponse; } catch { this.#rejectAll(new SpoolError("worker_protocol", "spool worker 返回无效 JSON")); continue; }
      const pending = this.#pending.get(response.requestId); if (!pending) continue; this.#pending.delete(response.requestId);
      if (response.ok) pending.resolve(response.result); else pending.reject(new SpoolError(response.error.code, response.error.message, response.error.details ?? {}));
    }
    if (Buffer.byteLength(this.#buffer, "utf8") > MAX_IPC_FRAME_BYTES) { this.#rejectAll(new SpoolError("worker_protocol", "spool worker 响应未完成帧超过字节上限")); this.#child.kill("SIGTERM"); }
  }
  #request<T>(body: Record<string, unknown>, timeoutMs = 15_000, operationKey = String(body.command)): Promise<T> {
    if (this.#closed) return Promise.reject(new SpoolError("closed", "spool 已关闭"));
    if (this.#unknown.has(operationKey)) return Promise.reject(new SpoolError("operation_unknown", "spool 操作超时，结果未知，请通过 pending 对账或重开"));
    if (this.#pending.size >= MAX_INFLIGHT) return Promise.reject(new SpoolError("queue_full", "spool IPC inflight 已达上限"));
    const requestId = this.#nextId++;
    const encoded = `${JSON.stringify({ requestId, ...body })}\n`;
    if (Buffer.byteLength(encoded, "utf8") > MAX_IPC_FRAME_BYTES) return Promise.reject(new SpoolError("ipc_limit", "spool IPC 请求超过 UTF-8 字节上限"));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(requestId); this.#unknown.add(operationKey); reject(new SpoolError("worker_timeout", "spool worker IPC 超时，结果未知")); }, timeoutMs);
      this.#pending.set(requestId, { resolve: (value) => { clearTimeout(timer); resolve(value as T); }, reject: (error) => { clearTimeout(timer); reject(error); } });
      this.#child.stdin.write(encoded);
    });
  }
  async initialize(options: OpenSpoolOptions): Promise<void> { await this.#request<void>({ command: "init", options }, 15_000, "init"); }
  async put(envelope: DeliveryEnvelope): Promise<SpoolReceipt> { return this.#request<SpoolReceipt>({ command: "put", envelope }, 15_000, `put:${envelope.id}`); }
  async pending(): Promise<DeliveryEnvelope[]> { return this.#request<DeliveryEnvelope[]>({ command: "pending" }, 15_000, "pending"); }
  async ack(id: string, authorityReceipt: JsonObject): Promise<void> { await this.#request<void>({ command: "ack", id, authorityReceipt }, 15_000, `ack:${id}`); }
  async close(): Promise<void> {
    if (this.#closed) return;
    try { await this.#request<void>({ command: "close" }, 500, "close"); } catch { /* 关闭路径有界，worker 挂起时直接终止 */ }
    this.#closed = true;
    if (!this.#child.killed) this.#child.kill("SIGTERM");
    this.#rejectAll(new SpoolError("closed", "spool 已关闭"));
  }
}

export async function openSpool(options: OpenSpoolOptions): Promise<Spool> {
  if (!options || typeof options.root !== "string" || !options.root || typeof options.keyPath !== "string" || !options.keyPath) throw new SpoolError("invalid_input", "spool root/keyPath 必须是非空路径");
  if (Object.keys(options).some((key) => !["root", "keyPath", "policy"].includes(key))) throw new SpoolError("invalid_input", "openSpool 选项含未知字段");
  const policy = options.policy ?? DEFAULT_SPOOL_POLICY;
  assertSpoolPolicy(policy);
  const workerPath = fileURLToPath(new URL("./spool-worker.ts", import.meta.url));
  const child = spawn(process.execPath, [workerPath, "--worker"], { stdio: ["pipe", "pipe", "pipe"] });
  const spool = new WorkerSpool(child);
  try {
    await spool.initialize({ root: options.root, keyPath: options.keyPath, policy });
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
  return spool;
}
