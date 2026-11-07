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

class WorkerSpool implements Spool {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
  #nextId = 1;
  #buffer = "";
  #closed = false;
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
      let response: WorkerResponse;
      try { response = JSON.parse(line) as WorkerResponse; } catch { this.#rejectAll(new SpoolError("worker_protocol", "spool worker 返回无效 JSON")); continue; }
      const pending = this.#pending.get(response.requestId); if (!pending) continue; this.#pending.delete(response.requestId);
      if (response.ok) pending.resolve(response.result); else pending.reject(new SpoolError(response.error.code, response.error.message, response.error.details ?? {}));
    }
  }
  #request<T>(body: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    if (this.#closed) return Promise.reject(new SpoolError("closed", "spool 已关闭"));
    const requestId = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(requestId); reject(new SpoolError("worker_timeout", "spool worker IPC 超时")); }, timeoutMs);
      this.#pending.set(requestId, { resolve: (value) => { clearTimeout(timer); resolve(value as T); }, reject: (error) => { clearTimeout(timer); reject(error); } });
      this.#child.stdin.write(`${JSON.stringify({ requestId, ...body })}\n`);
    });
  }
  async put(envelope: DeliveryEnvelope): Promise<SpoolReceipt> { return this.#request<SpoolReceipt>({ command: "put", envelope }); }
  async pending(): Promise<DeliveryEnvelope[]> { return this.#request<DeliveryEnvelope[]>({ command: "pending" }); }
  async ack(id: string, authorityReceipt: JsonObject): Promise<void> { await this.#request<void>({ command: "ack", id, authorityReceipt }); }
  async close(): Promise<void> {
    if (this.#closed) return;
    try { await this.#request<void>({ command: "close" }, 500); } catch { /* 关闭路径有界，worker 挂起时直接终止 */ }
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
    // 使用一次有界 JSON 行协议完成子进程初始化；主进程不执行 spool 文件 I/O。
    await new Promise<void>((resolve, reject) => {
      const requestId = 0;
      const timer = setTimeout(() => reject(new SpoolError("worker_timeout", "spool worker 初始化超时")), 15_000);
      const onData = (chunk: string) => {
        const line = chunk.trim();
        if (!line) return;
        try {
          const response = JSON.parse(line) as WorkerResponse;
          if (response.requestId !== requestId) return;
          clearTimeout(timer); child.stdout.off("data", onData);
          if (response.ok) resolve(); else reject(new SpoolError(response.error.code, response.error.message, response.error.details ?? {}));
        } catch (error) { clearTimeout(timer); child.stdout.off("data", onData); reject(error); }
      };
      child.stdout.on("data", onData);
      child.stdin.write(`${JSON.stringify({ requestId, command: "init", options: { root: options.root, keyPath: options.keyPath, policy } })}\n`);
    });
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
  return spool;
}
