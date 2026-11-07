import { constants } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, unlink, lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertSpoolPolicy, type SpoolPolicy } from "../config/spool-policy.js";
import { assertDeliveryEnvelope, assertJsonObject, canonicalJson, digest, SpoolError, type DeliveryEnvelope, type SpoolReceipt } from "../types/delivery.js";
import type { JsonObject } from "../types/json.js";

type SpoolOptions = { root: string; keyPath: string; policy: SpoolPolicy };
type Header = { version: 1; id: string; payloadHash: string; nonce: string; tag: string };
const headerKeys = ["version", "id", "payloadHash", "nonce", "tag"];
const protocol = "ez-buddy-spool/1";
const MAX_IPC_FRAME_BYTES = 1024 * 1024;
const MAX_QUEUE = 64;
const MAX_PENDING_RESPONSE_BYTES = 1024 * 1024;
const MAX_AUTHORITY_RECEIPT_BYTES = 128 * 1024;

function fail(code: string, message: string, details: JsonObject = {}): never { throw new SpoolError(code, message, details); }
function encodedId(id: string): string { return Buffer.from(id, "utf8").toString("hex"); }
function recordPath(root: string, id: string): string { return join(root, "records", `${encodedId(id)}.spool`); }
function ackPath(root: string, id: string): string { return join(root, "acks", `${encodedId(id)}.ack`); }
async function syncDirectory(path: string): Promise<void> { const handle = await open(path, "r"); try { await handle.sync(); } finally { await handle.close(); } }

async function ensureKey(options: SpoolOptions): Promise<Buffer> {
  await mkdir(options.root, { recursive: true, mode: 0o700 });
  await chmod(options.root, 0o700);
  await mkdir(join(options.root, "records"), { recursive: true, mode: 0o700 });
  await mkdir(join(options.root, "acks"), { recursive: true, mode: 0o700 });
  await chmod(join(options.root, "records"), 0o700); await chmod(join(options.root, "acks"), 0o700);
  const rootEntries = await readdir(options.root);
  const unknownRoot = rootEntries.filter((name) => !["records", "acks", options.keyPath.split("/").pop()!].includes(name));
  let info;
  try { info = await lstat(options.keyPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (info) {
    if (!info.isFile() || info.isSymbolicLink()) fail("key_invalid", "密钥路径必须是普通文件");
    const key = await readFile(options.keyPath);
    if (key.length !== 32) fail("key_invalid", "密钥必须是 32 字节 AES-256 密钥");
    await chmod(options.keyPath, 0o600);
    for (const [directory, suffix] of [["records", ".spool"], ["acks", ".ack"]] as const) {
      for (const name of await readdir(join(options.root, directory))) {
        if (name.endsWith(".tmp")) fail("partial_write", "发现未完成的 spool 临时记录");
        if (!new RegExp(`^[0-9a-f]+\\${suffix}$`).test(name)) fail("invalid_storage", "spool 目录含未知条目");
      }
    }
    if (unknownRoot.length > 0) fail("invalid_storage", "spool 根目录含未知条目");
    return key;
  }
  const recordEntries = await readdir(join(options.root, "records"));
  const ackEntries = await readdir(join(options.root, "acks"));
  if (recordEntries.length > 0 || ackEntries.length > 0 || unknownRoot.length > 0) fail("key_missing", "已有 spool 状态但密钥缺失");
  const key = randomBytes(32);
  const handle = await open(options.keyPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try { await handle.writeFile(key); await handle.sync(); } finally { await handle.close(); }
  await chmod(options.keyPath, 0o600); await syncDirectory(dirname(options.keyPath));
  return key;
}

async function atomicWrite(path: string, bytes: Buffer): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try { await handle.write(bytes); await handle.sync(); } finally { await handle.close(); }
  try { await rename(temporary, path); await syncDirectory(dirname(path)); } catch (error) { await rm(temporary, { force: true }); throw error; }
}

function serializeRecord(key: Buffer, envelope: DeliveryEnvelope): Buffer {
  const plaintext = Buffer.from(canonicalJson(envelope), "utf8");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`${protocol}:${envelope.id}:${envelope.payloadHash}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const header: Header = { version: 1, id: envelope.id, payloadHash: envelope.payloadHash, nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
  return Buffer.concat([Buffer.from(canonicalJson(header as unknown as JsonObject), "utf8"), Buffer.from("\n"), ciphertext]);
}

function parseHeader(value: unknown): Header {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("integrity_error", "spool 记录头不是对象");
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).length !== headerKeys.length || headerKeys.some((key) => !Object.prototype.hasOwnProperty.call(candidate, key))) fail("integrity_error", "spool 记录头字段无效");
  if (candidate.version !== 1 || typeof candidate.id !== "string" || !candidate.id || typeof candidate.payloadHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(candidate.payloadHash) || typeof candidate.nonce !== "string" || typeof candidate.tag !== "string") fail("integrity_error", "spool 记录头字段无效");
  let nonce: Buffer; let tag: Buffer;
  try { nonce = strictBase64(candidate.nonce, 12); tag = strictBase64(candidate.tag, 16); } catch { fail("integrity_error", "spool nonce 或 tag 编码无效"); }
  if (nonce.length !== 12 || tag.length !== 16) fail("integrity_error", "spool nonce 或 tag 长度无效");
  return candidate as Header;
}

function strictBase64(value: unknown, expectedBytes?: number): Buffer {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/.test(value)) fail("integrity_error", "base64 编码不是规范形式");
  const bytes = Buffer.from(value, "base64");
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) fail("integrity_error", "base64 字节长度不符合合同");
  if (bytes.toString("base64") !== value) fail("integrity_error", "base64 编码不是规范形式");
  return bytes;
}

async function decodeRecord(key: Buffer, path: string): Promise<DeliveryEnvelope> {
  let bytes: Buffer;
  try { bytes = await readFile(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") fail("gap", "spool 记录不存在"); fail("integrity_error", `spool 记录无法读取: ${(error as Error).message}`); }
  const newline = bytes.indexOf(10);
  if (newline <= 0 || newline === bytes.length - 1) fail("integrity_error", "spool 记录缺少完整密文");
  let header: Header;
  try { header = parseHeader(JSON.parse(bytes.subarray(0, newline).toString("utf8"))); } catch (error) { if (error instanceof SpoolError) throw error; fail("integrity_error", "spool 记录头 JSON 无效"); }
  const nonce = Buffer.from(header.nonce, "base64"); const tag = Buffer.from(header.tag, "base64");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(`${protocol}:${header.id}:${header.payloadHash}`, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(bytes.subarray(newline + 1)), decipher.final()]);
    const text = plaintext.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(plaintext)) fail("integrity_error", "spool 明文不是完整 UTF-8");
    const parsed = JSON.parse(text) as unknown;
    assertDeliveryEnvelope(parsed);
    if (canonicalJson(parsed) !== text) fail("integrity_error", "spool 明文 JSON 不是 canonical 字节");
    const filename = path.split("/").pop() ?? "";
    if (!filename.endsWith(".spool") || filename.slice(0, -6) !== encodedId(parsed.id)) fail("integrity_error", "spool 文件名与交付 ID 不一致");
    if (parsed.id !== header.id || parsed.payloadHash !== header.payloadHash || digest(parsed.body) !== parsed.payloadHash) fail("integrity_error", "spool 明文摘要或身份不匹配");
    return parsed;
  } catch (error) {
    if (error instanceof SpoolError) throw error;
    fail("integrity_error", "spool 密文认证失败");
  }
}

async function recordBytes(root: string): Promise<number> {
  const files = (await readdir(join(root, "records"))).filter((name) => name.endsWith(".spool"));
  let total = 0; for (const file of files) total += (await stat(join(root, "records", file))).size; return total;
}
async function spoolBytes(root: string): Promise<number> {
  let total = 0;
  for (const directory of ["records", "acks"] as const) for (const file of await readdir(join(root, directory))) total += (await stat(join(root, directory, file))).size;
  return total;
}
async function ackBytes(root: string): Promise<number> {
  const files = (await readdir(join(root, "acks"))).filter((name) => name.endsWith(".ack"));
  let total = 0; for (const file of files) total += (await stat(join(root, "acks", file))).size; return total;
}

async function validateAcks(root: string): Promise<void> {
  for (const file of (await readdir(join(root, "acks"))).filter((name) => name.endsWith(".ack"))) {
    let parsed: unknown; const bytes = await readFile(join(root, "acks", file));
    try { parsed = JSON.parse(bytes.toString("utf8")); } catch { fail("integrity_error", "ACK receipt JSON 损坏"); }
    if ((await stat(join(root, "acks", file))).size > MAX_AUTHORITY_RECEIPT_BYTES) fail("quota_exceeded", "ACK receipt 超过大小上限");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("integrity_error", "ACK receipt 不是对象");
    const value = parsed as Record<string, unknown>;
    if (Object.keys(value).length !== 4 || value.version !== 1 || typeof value.id !== "string" || typeof value.payloadHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.payloadHash) || !value.authorityReceipt || typeof value.authorityReceipt !== "object" || Array.isArray(value.authorityReceipt)) fail("integrity_error", "ACK receipt 字段损坏");
    assertJsonObject(value.authorityReceipt, "authorityReceipt");
    if (file.slice(0, -4) !== encodedId(value.id)) fail("integrity_error", "ACK 文件名与交付 ID 不一致");
    if (canonicalJson(parsed as unknown as JsonObject) !== bytes.toString("utf8")) fail("integrity_error", "ACK receipt 不是 canonical JSON");
  }
}

async function readAck(root: string, id: string): Promise<{ payloadHash: string; authorityReceipt: JsonObject } | null> {
  try {
    const bytes = await readFile(ackPath(root, id));
    if (bytes.length > MAX_AUTHORITY_RECEIPT_BYTES) fail("quota_exceeded", "ACK receipt 超过大小上限");
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (!parsed || Object.keys(parsed).length !== 4 || parsed.version !== 1 || parsed.id !== id || typeof parsed.payloadHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(parsed.payloadHash) || !parsed.authorityReceipt || typeof parsed.authorityReceipt !== "object" || Array.isArray(parsed.authorityReceipt)) fail("integrity_error", "ACK receipt 字段损坏");
    assertJsonObject(parsed.authorityReceipt, "authorityReceipt");
    if (canonicalJson(parsed as unknown as JsonObject) !== bytes.toString("utf8")) fail("integrity_error", "ACK receipt 不是 canonical JSON");
    return { payloadHash: parsed.payloadHash, authorityReceipt: parsed.authorityReceipt as JsonObject };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof SpoolError) throw error;
    fail("integrity_error", "ACK receipt 无法读取");
  }
}

export class DirectSpool {
  readonly #options: SpoolOptions;
  readonly #key: Buffer;
  #closed = false;
  private constructor(options: SpoolOptions, key: Buffer) { this.#options = options; this.#key = key; }
  static async open(options: SpoolOptions): Promise<DirectSpool> {
    assertSpoolPolicy(options.policy);
    const key = await ensureKey(options);
    const partials = (await readdir(join(options.root, "records"))).filter((name) => name.endsWith(".tmp"));
    const ackPartials = (await readdir(join(options.root, "acks"))).filter((name) => name.endsWith(".tmp"));
    if (partials.length > 0 || ackPartials.length > 0) fail("partial_write", "发现未完成的 spool 临时记录");
    const spool = new DirectSpool(options, key);
    await validateAcks(options.root);
    for (const file of (await readdir(join(options.root, "records"))).filter((name) => name.endsWith(".spool"))) {
      const path = join(options.root, "records", file);
      const envelope = await decodeRecord(key, path);
      const acknowledged = await readAck(options.root, envelope.id);
      if (acknowledged) {
        if (acknowledged.payloadHash !== envelope.payloadHash) fail("integrity_error", "ACK receipt 与正文摘要不一致");
        await unlink(path);
      }
    }
    await syncDirectory(join(options.root, "records"));
    return spool;
  }
  #ensureOpen(): void { if (this.#closed) fail("closed", "spool 已关闭"); }
  async put(envelope: DeliveryEnvelope): Promise<SpoolReceipt> {
    this.#ensureOpen();
    const candidate = envelope as unknown as Record<string, unknown>;
    if (candidate && typeof candidate === "object" && typeof candidate.id === "string" && candidate.id.length > 0) {
      const path = recordPath(this.#options.root, candidate.id);
      try {
        await stat(path);
        const existing = await decodeRecord(this.#key, path);
        if (typeof candidate.payloadHash !== "string" || candidate.payloadHash !== existing.payloadHash || !candidate.body || canonicalJson(existing.body) !== canonicalJson(candidate.body as never)) fail("idempotency_conflict", "同一交付 ID 的正文或摘要不一致");
        assertDeliveryEnvelope(envelope);
        return { id: envelope.id, payloadHash: envelope.payloadHash, state: "pending_commit" };
      } catch (error) {
        if (error instanceof SpoolError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    assertDeliveryEnvelope(envelope);
    const acknowledged = await readAck(this.#options.root, envelope.id);
    if (acknowledged) {
      if (acknowledged.payloadHash !== envelope.payloadHash) fail("idempotency_conflict", "已确认交付的摘要不能替换");
      fail("already_acked", "交付已存在持久 Authority receipt");
    }
    const plaintextSize = Buffer.byteLength(canonicalJson(envelope), "utf8");
    if (plaintextSize > this.#options.policy.maxEnvelopeBytes) fail("quota_exceeded", "envelope 超过大小上限");
    const path = recordPath(this.#options.root, envelope.id);
    const bytes = serializeRecord(this.#key, envelope);
    const used = await spoolBytes(this.#options.root);
    if (bytes.length > this.#options.policy.maxBytes || used + bytes.length + this.#options.policy.terminalReserveBytes > this.#options.policy.maxBytes) fail("quota_exceeded", "spool 配额不足，终态预留不可占用");
    await atomicWrite(path, bytes);
    return { id: envelope.id, payloadHash: envelope.payloadHash, state: "pending_commit" };
  }
  async pending(): Promise<DeliveryEnvelope[]> {
    this.#ensureOpen(); const result: DeliveryEnvelope[] = [];
    for (const file of (await readdir(join(this.#options.root, "records"))).filter((name) => name.endsWith(".spool")).sort()) {
      const item = await decodeRecord(this.#key, join(this.#options.root, "records", file));
      if (Date.now() - Date.parse(item.createdAt) > this.#options.policy.retentionMs) process.stderr.write(`告警：spool 收件 ${item.id} 已超过待交付保留期，仍保留未 ACK 数据\n`);
      result.push(item);
    }
    const sorted = result.sort((a, b) => a.id.localeCompare(b.id));
    if (Buffer.byteLength(JSON.stringify(sorted), "utf8") > MAX_PENDING_RESPONSE_BYTES) fail("response_too_large", "pending 响应超过 UTF-8 字节上限");
    return sorted;
  }
  async ack(id: string, authorityReceipt: JsonObject): Promise<void> {
    this.#ensureOpen(); if (typeof id !== "string" || !id) fail("invalid_input", "ACK id 必须是非空字符串"); assertJsonObject(authorityReceipt, "authorityReceipt");
    const path = recordPath(this.#options.root, id); const receiptPath = ackPath(this.#options.root, id);
    const existingReceipt = await readAck(this.#options.root, id);
    if (existingReceipt) {
      if (canonicalJson(existingReceipt.authorityReceipt) !== canonicalJson(authorityReceipt)) fail("idempotency_conflict", "已有 ACK receipt 与本次回执不一致");
      try {
        const residual = await decodeRecord(this.#key, path);
        if (existingReceipt.payloadHash !== residual.payloadHash) fail("integrity_error", "已有 ACK receipt 与正文摘要不一致");
        await unlink(path); await syncDirectory(join(this.#options.root, "records"));
      } catch (error) {
        if (!(error instanceof SpoolError) || error.code !== "gap") throw error;
      }
      return;
    }
    let envelope: DeliveryEnvelope;
    try { await stat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") fail("gap", "ACK 对应正文不存在"); throw error; }
    envelope = await decodeRecord(this.#key, path);
    const persisted = canonicalJson({ version: 1, id, payloadHash: envelope.payloadHash, authorityReceipt } as unknown as JsonObject);
    if (Buffer.byteLength(persisted, "utf8") > MAX_AUTHORITY_RECEIPT_BYTES) fail("quota_exceeded", "ACK receipt 超过大小上限");
    const used = await spoolBytes(this.#options.root);
    if (used + Buffer.byteLength(persisted, "utf8") > this.#options.policy.maxBytes) fail("quota_exceeded", "ACK receipt 写入会超过 spool 配额");
    await atomicWrite(receiptPath, Buffer.from(persisted, "utf8"));
    await unlink(path); await syncDirectory(join(this.#options.root, "records"));
  }
  async close(): Promise<void> { this.#closed = true; }
}

type Request = { requestId: number; command: "init" | "put" | "pending" | "ack" | "close"; options?: SpoolOptions; envelope?: DeliveryEnvelope; id?: string; authorityReceipt?: JsonObject };
let direct: DirectSpool | undefined;
function respond(requestId: number, result?: unknown, error?: unknown): void {
  const body = error instanceof SpoolError ? { requestId, ok: false, error: { code: error.code, message: error.message, details: error.details } } : error ? { requestId, ok: false, error: { code: "io_error", message: error instanceof Error ? error.message : "spool worker 失败" } } : { requestId, ok: true, result };
  const encoded = JSON.stringify(body);
  if (Buffer.byteLength(encoded, "utf8") > MAX_IPC_FRAME_BYTES) process.stdout.write(`${JSON.stringify({ requestId, ok: false, error: { code: "response_too_large", message: "spool worker 响应超过 UTF-8 字节上限" } })}\n`);
  else process.stdout.write(`${encoded}\n`);
}

export function startSpoolWorkerProcess(): void {
  let buffer = "";
  const queue: Request[] = [];
  let processing = false;
  const runQueue = async () => {
    if (processing) return;
    processing = true;
    while (queue.length > 0) {
      const request = queue.shift()!;
      try {
        if (request.command === "init") { if (!request.options) fail("invalid_input", "worker 初始化缺少选项"); direct = await DirectSpool.open(request.options); respond(request.requestId, null); }
        else if (!direct) fail("not_initialized", "worker 尚未初始化");
        else if (request.command === "put") respond(request.requestId, await direct.put(request.envelope!));
        else if (request.command === "pending") respond(request.requestId, await direct.pending());
        else if (request.command === "ack") respond(request.requestId, await direct.ack(request.id!, request.authorityReceipt!));
        else { await direct.close(); respond(request.requestId, null); process.stdin.pause(); }
      } catch (error) { respond(request.requestId, undefined, error); }
    }
    processing = false;
  };
  const parseRequest = (line: string): Request => {
    if (Buffer.byteLength(line, "utf8") > MAX_IPC_FRAME_BYTES) fail("ipc_limit", "spool IPC 请求超过 UTF-8 字节上限");
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("invalid_input", "worker 请求必须是对象");
    const value = parsed as Record<string, unknown>;
    if (!Number.isSafeInteger(value.requestId) || (value.requestId as number) < 0 || typeof value.command !== "string" || !["init", "put", "pending", "ack", "close"].includes(value.command)) fail("invalid_input", "worker 请求头无效");
    const common = ["requestId", "command"];
    if (value.command === "init") { if (Object.keys(value).some((key) => ![...common, "options"].includes(key)) || !value.options) fail("invalid_input", "init 请求字段无效"); }
    else if (value.command === "put") { if (Object.keys(value).some((key) => ![...common, "envelope"].includes(key)) || !value.envelope) fail("invalid_input", "put 请求字段无效"); }
    else if (value.command === "pending" || value.command === "close") { if (Object.keys(value).length !== common.length) fail("invalid_input", "worker 请求字段无效"); }
    else if (value.command === "ack") { if (Object.keys(value).some((key) => ![...common, "id", "authorityReceipt"].includes(key)) || typeof value.id !== "string" || !value.id || !value.authorityReceipt) fail("invalid_input", "ack 请求字段无效"); }
    return value as Request;
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); newline = buffer.indexOf("\n");
      if (Buffer.byteLength(line, "utf8") > MAX_IPC_FRAME_BYTES) { process.stderr.write("spool worker IPC 单帧超过上限\n"); process.exitCode = 1; process.stdin.pause(); return; }
      try { if (queue.length >= MAX_QUEUE) fail("queue_full", "worker 待处理队列已达上限"); queue.push(parseRequest(line)); void runQueue(); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : "worker 请求拒绝"}\n`); }
    }
    if (Buffer.byteLength(buffer, "utf8") > MAX_IPC_FRAME_BYTES) { process.stderr.write("spool worker IPC 未完成帧超过上限\n"); process.exitCode = 1; process.stdin.pause(); }
  });
}

if (process.argv.includes("--worker")) startSpoolWorkerProcess();
